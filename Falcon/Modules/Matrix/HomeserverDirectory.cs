using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Falcon.Modules.Matrix;

/// <summary>
/// Finds the client API of another Matrix server named at sign-in ("matrix.org" ->
/// https://matrix-client.matrix.org/), the way every Matrix client does: its
/// /.well-known/matrix/client, else the name itself; it must answer /_matrix/client/versions.
/// https only, public addresses only (the connection itself is checked too, see MatrixModule).
/// Found servers are remembered for an hour, missing ones for two minutes.
/// </summary>
public sealed partial class HomeserverDirectory
{
    private readonly MatrixRuntime _matrix;
    private readonly ILogger<HomeserverDirectory> _logger;

    public HomeserverDirectory(MatrixRuntime matrix, ILogger<HomeserverDirectory> logger)
    {
        _matrix = matrix;
        _logger = logger;
        // Other settings (another proxy, Tor on / off): what was found before may not hold any more.
        matrix.Changed += () => _known.Clear();
    }

    /// <summary>MATRIX goes through Tor (a proxy, or a .onion Homeserver): .onion servers may be named too.</summary>
    private bool OverTor => _matrix.OverTor;

    // A v3 onion address: 56 base32 characters.
    [GeneratedRegex(@"^[a-z2-7]{56}\.onion$")]
    private static partial Regex OnionPattern();

    private static bool IsOnion(string name) => OnionPattern().IsMatch(name);

    private static readonly TimeSpan KeepFound = TimeSpan.FromHours(1);
    private static readonly TimeSpan KeepMissing = TimeSpan.FromMinutes(2);
    private const int MaxAnswerBytes = 64 * 1024;
    private readonly ConcurrentDictionary<string, (Uri? Home, DateTime At)> _known = new();

    // A DNS name with at least one dot (no "localhost", no bare LAN names), optional port.
    [GeneratedRegex(@"^(?=.{4,253}(:|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$")]
    private static partial Regex NamePattern();

    public bool ValidName(string name) => (OverTor && IsOnion(name)) || PublicName(name);

    private static bool PublicName(string name) =>
        NamePattern().IsMatch(name) && !name.EndsWith(".local", StringComparison.Ordinal) &&
        !name.EndsWith(".lan", StringComparison.Ordinal) && !name.EndsWith(".internal", StringComparison.Ordinal) &&
        !name.EndsWith(".onion", StringComparison.Ordinal) && !IPAddress.TryParse(name.Split(':')[0], out _);

    /// <summary>The server's client API (ends with "/"), or null when there is no Matrix server there.</summary>
    public async Task<Uri?> ResolveAsync(string name, CancellationToken token)
    {
        if (_known.TryGetValue(name, out var known) &&
            DateTime.UtcNow - known.At < (known.Home is null ? KeepMissing : KeepFound))
            return known.Home;

        Uri? home = null;
        try
        {
            var client = _matrix.External;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(OverTor ? 60 : 15)); // a Tor circuit takes a while

            // An onion is reached over plain http: Tor itself encrypts and authenticates it.
            var onion = IsOnion(name);
            var candidate = new Uri($"{(onion ? "http" : "https")}://{name}/");
            using (var wellKnown = await GetJsonAsync(client, new Uri(candidate, ".well-known/matrix/client"), timeout.Token))
            {
                if (wellKnown?.RootElement.TryGetProperty("m.homeserver", out var hs) == true &&
                    hs.TryGetProperty("base_url", out var baseUrl) &&
                    Uri.TryCreate(baseUrl.GetString()?.TrimEnd('/') + "/", UriKind.Absolute, out var announced) &&
                    (announced.Scheme == Uri.UriSchemeHttps || (announced.Scheme == Uri.UriSchemeHttp && IsOnion(announced.Host))) &&
                    string.IsNullOrEmpty(announced.Query))
                    candidate = announced;
            }
            using var versions = await GetJsonAsync(client, new Uri(candidate, "_matrix/client/versions"), timeout.Token);
            if (versions?.RootElement.TryGetProperty("versions", out _) == true) home = candidate;
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or JsonException or UriFormatException)
        {
            if (token.IsCancellationRequested) throw;
            _logger.LogInformation("Matrix server {Name} not found: {Message}", name, ex.Message);
        }
        _known[name] = (home, DateTime.UtcNow);
        return home;
    }

    private static async Task<JsonDocument?> GetJsonAsync(HttpClient client, Uri url, CancellationToken token)
    {
        using var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token);
        if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength > MaxAnswerBytes) return null;
        await using var body = await response.Content.ReadAsStreamAsync(token);
        var buffer = new MemoryStream();
        var chunk = new byte[8192];
        int read;
        while ((read = await body.ReadAsync(chunk, token)) > 0)
        {
            buffer.Write(chunk, 0, read);
            if (buffer.Length > MaxAnswerBytes) return null;
        }
        buffer.Position = 0;
        try { return await JsonDocument.ParseAsync(buffer, cancellationToken: token); }
        catch (JsonException) { return null; }
    }

    /// <summary>An address on the internet - not this machine, the LAN, link-local, CGNAT, multicast...</summary>
    public static bool IsPublic(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (IPAddress.IsLoopback(address)) return false;
        if (address.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = address.GetAddressBytes();
            return !(b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 ||
                     (b[0] == 100 && b[1] >= 64 && b[1] < 128) ||       // CGNAT
                     (b[0] == 169 && b[1] == 254) ||                     // link-local
                     (b[0] == 172 && b[1] >= 16 && b[1] < 32) ||
                     (b[0] == 192 && b[1] == 168) ||
                     (b[0] == 192 && b[1] == 0 && b[2] == 0) ||
                     (b[0] == 198 && (b[1] == 18 || b[1] == 19)));       // benchmarking
        }
        if (address.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = address.GetAddressBytes();
            return !(address.Equals(IPAddress.IPv6Any) || address.IsIPv6LinkLocal || address.IsIPv6SiteLocal ||
                     address.IsIPv6Multicast || (b[0] & 0xfe) == 0xfc ||  // unique local fc00::/7
                     address.IsIPv6Teredo || (b[0] == 0x20 && b[1] == 0x02) || // tunnels to v4 (6to4)
                     (b[0] == 0 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b)); // NAT64
        }
        return false;
    }
}
