using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using Falcon.Infrastructure.Storage;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Matrix;

/// <summary>
/// MATRIX's server-side settings as they are right now, and the HTTP clients that follow them.
///
/// The settings file (appsettings / falcon.conf / falcon.env, section "Matrix") gives the
/// defaults; an admin can change them in Falcon itself (USERS -> SERVER -> MATRIX). Those
/// changes are kept in matrix-settings.json in the data folder (so they are in the backup) and
/// take effect at once: the clients are rebuilt, no restart.
///
///   Homeserver        this Falcon's own Matrix server (http://127.0.0.1:8008, or an .onion)
///   ServerName        the part after ":" in its user IDs (example.org)
///   AllowOtherServers sign-in may name another server (matrix.org...)
///   Proxy             e.g. Tor "socks5://127.0.0.1:9050": other servers always go through it, the
///                     own one too unless it is on this machine / in the home network. "" = off.
///                     An .onion Homeserver implies Tor at 127.0.0.1:9050.
/// </summary>
public sealed class MatrixRuntime : IDisposable
{
    /// <summary>What an admin changed; null = the settings file's value.</summary>
    public sealed record Saved(string? Homeserver, string? ServerName, bool? AllowOtherServers, string? Proxy);

    private readonly string _file;
    private readonly MatrixOptions _defaults;
    private readonly ILogger<MatrixRuntime> _logger;
    private readonly Lock _lock = new();
    private Saved _saved = new(null, null, null, null);
    private State _state;

    private sealed record State(MatrixOptions Current, string? Proxy, bool OwnDirect, HttpClient Own, HttpClient External);

    public MatrixRuntime(FalconPaths paths, IOptions<MatrixOptions> defaults, ILogger<MatrixRuntime> logger)
    {
        _file = Path.Combine(paths.DataDirectory, "matrix-settings.json");
        _defaults = defaults.Value;
        _logger = logger;
        try
        {
            if (File.Exists(_file))
                _saved = JsonSerializer.Deserialize<Saved>(File.ReadAllText(_file), JsonSerializerOptions.Web) ?? _saved;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            logger.LogWarning(ex, "{File} could not be read - using the settings file's Matrix values", _file);
        }
        _state = Build(_saved);
    }

    /// <summary>Raised after a change (the directory of other servers forgets what it found).</summary>
    public event Action? Changed;

    /// <summary>The values in effect (Proxy: the proxy actually used, "" = none).</summary>
    public MatrixOptions Current => _state.Current;
    public MatrixOptions Defaults => _defaults;
    public Saved Overrides => _saved;

    /// <summary>Requests go through a proxy (Tor) - .onion servers may be named too.</summary>
    public bool OverTor => _state.Proxy is not null;

    /// <summary>The own homeserver is reached directly (this machine / home network, or no proxy).</summary>
    public bool OwnDirect => _state.OwnDirect;

    /// <summary>Client for this Falcon's own homeserver.</summary>
    public HttpClient Own => _state.Own;

    /// <summary>Client for other homeservers (public addresses only, or through the proxy).</summary>
    public HttpClient External => _state.External;

    /// <summary>Applies and stores an admin's change. Returns an error text, or null when done.</summary>
    public string? Save(Saved wanted)
    {
        if (wanted.Homeserver is { Length: > 0 } home)
        {
            if (!Uri.TryCreate(home.Trim(), UriKind.Absolute, out var url) || (url.Scheme != Uri.UriSchemeHttp && url.Scheme != Uri.UriSchemeHttps) ||
                !string.IsNullOrEmpty(url.UserInfo) || !string.IsNullOrEmpty(url.Query) || !string.IsNullOrEmpty(url.Fragment))
                return "BadHomeserver";
            // Plain http only where nothing crosses the internet unencrypted: this machine, the home
            // network, or an .onion (Tor encrypts that itself). Anywhere else Matrix passwords and
            // access tokens would travel in clear text - https only.
            if (url.Scheme == Uri.UriSchemeHttp && !OnThisNetwork(url.AbsoluteUri) &&
                !url.Host.EndsWith(".onion", StringComparison.OrdinalIgnoreCase))
                return "HomeserverNeedsHttps";
        }
        if (wanted.Proxy is { Length: > 0 } proxy)
        {
            if (!Uri.TryCreate(proxy.Trim(), UriKind.Absolute, out var p) || p.Scheme is not ("socks5" or "socks5h" or "socks4" or "socks4a" or "http") ||
                !string.IsNullOrEmpty(p.UserInfo))
                return "BadProxy";
            // Tor runs on this machine. A proxy elsewhere would see every Matrix request - for an
            // .onion homeserver (plain http inside Tor) even the access tokens - so it is refused.
            if (!p.IsLoopback && !p.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase))
                return "ProxyNotLocal";
        }
        if (wanted.ServerName is { Length: > 0 } name && (name.Length > 255 || name.Any(c => char.IsWhiteSpace(c) || c is '@' or '/')))
            return "BadServerName";

        lock (_lock)
        {
            var old = _state;
            _saved = new Saved(
                string.IsNullOrWhiteSpace(wanted.Homeserver) ? null : wanted.Homeserver.Trim().TrimEnd('/'),
                string.IsNullOrWhiteSpace(wanted.ServerName) ? null : wanted.ServerName.Trim().ToLowerInvariant(),
                wanted.AllowOtherServers,
                wanted.Proxy?.Trim()); // "" = off on purpose; null = the settings file's
            _state = Build(_saved);
            var temp = _file + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(_saved, JsonSerializerOptions.Web));
            File.Move(temp, _file, overwrite: true);
            // Requests still running on the old clients finish first (a /sync waits up to 30 s, but
            // a 100 MB upload over Tor can take many minutes).
            _ = Task.Delay(TimeSpan.FromMinutes(30)).ContinueWith(_ => { old.Own.Dispose(); old.External.Dispose(); },
                TaskScheduler.Default);
        }
        _logger.LogInformation("Matrix settings changed: homeserver {Home}, proxy {Proxy}, other servers {Others}",
            Current.Homeserver, OverTor ? Current.Proxy : "none", Current.AllowOtherServers ? "allowed" : "not allowed");
        Changed?.Invoke();
        return null;
    }

    /// <summary>Can the proxy (Tor) be reached at all? (A plain TCP connection to its port.)</summary>
    public async Task<string?> CheckProxyAsync(CancellationToken token)
    {
        if (!Uri.TryCreate(_state.Proxy, UriKind.Absolute, out var proxy)) return null;
        try
        {
            using var socket = new Socket(SocketType.Stream, ProtocolType.Tcp);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(5));
            await socket.ConnectAsync(proxy.Host, proxy.Port, timeout.Token);
            return "ok";
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException)
        {
            return ex is OperationCanceledException ? "timeout" : ex.Message;
        }
    }

    private State Build(Saved saved)
    {
        var current = new MatrixOptions
        {
            Homeserver = saved.Homeserver ?? _defaults.Homeserver,
            ServerName = saved.ServerName ?? _defaults.ServerName,
            AllowOtherServers = saved.AllowOtherServers ?? _defaults.AllowOtherServers,
            MaxUploadMB = _defaults.MaxUploadMB,
        };
        var proxyUrl = saved.Proxy ?? _defaults.Proxy;
        if (string.IsNullOrWhiteSpace(proxyUrl) &&
            Uri.TryCreate(current.Homeserver, UriKind.Absolute, out var home) &&
            home.Host.EndsWith(".onion", StringComparison.OrdinalIgnoreCase))
            proxyUrl = MatrixOptions.LocalTor; // an onion is reachable only through Tor
        var proxyText = string.IsNullOrWhiteSpace(proxyUrl) ? null : proxyUrl.Trim();
        current.Proxy = proxyText ?? "";

        // BypassProxyOnLocal false + no bypass list: what is sent to the proxy goes through it;
        // the target's name goes to it unresolved (SOCKS5 with a domain name) - no DNS leak.
        var proxy = proxyText is null ? null : new WebProxy(proxyText) { BypassProxyOnLocal = false };
        var ownDirect = proxy is null || OnThisNetwork(current.Homeserver);
        var own = new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false, // a redirect would be the browser's business, not Falcon's
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.None, // bytes pass through as they are
            Proxy = ownDirect ? null : proxy,
            UseProxy = !ownDirect,
        }) { Timeout = TimeSpan.FromMinutes(5) }; // /sync waits up to 30 s
        // Other homeservers: through the proxy, or directly but only to public addresses -
        // checked on every connection, after DNS, so a name that points (or later re-points) at
        // 127.0.0.1, the LAN or the board's own services is refused (no way into the home network).
        var external = new HttpClient(proxy is not null
            ? new SocketsHttpHandler
            {
                AllowAutoRedirect = false, UseCookies = false, AutomaticDecompression = DecompressionMethods.None,
                Proxy = proxy, UseProxy = true,
            }
            : new SocketsHttpHandler
            {
                AllowAutoRedirect = false, UseCookies = false, AutomaticDecompression = DecompressionMethods.None,
                UseProxy = false, ConnectCallback = ConnectPublicOnlyAsync,
            }) { Timeout = TimeSpan.FromMinutes(5) };
        return new State(current, proxyText, ownDirect, own, external);
    }

    /// <summary>The homeserver address is this machine or the home network (localhost, 127.x, 192.168.x...).</summary>
    public static bool OnThisNetwork(string? homeserver)
    {
        if (!Uri.TryCreate(homeserver, UriKind.Absolute, out var home)) return false;
        if (home.IsLoopback || home.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)) return true;
        return IPAddress.TryParse(home.Host.Trim('[', ']'), out var ip) && !HomeserverDirectory.IsPublic(ip);
    }

    private static async ValueTask<Stream> ConnectPublicOnlyAsync(SocketsHttpConnectionContext context, CancellationToken token)
    {
        var addresses = (await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, token))
            .Where(HomeserverDirectory.IsPublic)
            // IPv4 first: many homes have no working IPv6, and a dead IPv6 route only times out.
            .OrderBy(a => a.AddressFamily == AddressFamily.InterNetwork ? 0 : 1)
            .ToList();
        if (addresses.Count == 0) throw new HttpRequestException($"{context.DnsEndPoint.Host}: not a public address");

        Exception? last = null;
        foreach (var address in addresses)
        {
            var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            try
            {
                using var attempt = CancellationTokenSource.CreateLinkedTokenSource(token);
                attempt.CancelAfter(TimeSpan.FromSeconds(5)); // then the next address
                await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), attempt.Token);
                return new NetworkStream(socket, ownsSocket: true);
            }
            catch (Exception ex) when (!token.IsCancellationRequested)
            {
                socket.Dispose();
                last = ex;
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        }
        throw new HttpRequestException($"{context.DnsEndPoint.Host}: no address answers ({last?.Message})", last);
    }

    public void Dispose()
    {
        _state.Own.Dispose();
        _state.External.Dispose();
    }
}
