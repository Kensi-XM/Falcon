using System.Net;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Matrix;

/// <summary>"Matrix" in appsettings.json: where the Matrix homeserver (Continuwuity, Synapse...) answers.</summary>
public sealed class MatrixOptions
{
    public const string Section = "Matrix";

    /// <summary>The homeserver's client API as Falcon reaches it, usually on the same machine.</summary>
    public string Homeserver { get; set; } = "http://127.0.0.1:8008";

    /// <summary>The server name in user IDs (@name:server_name). Empty = asked from the homeserver.</summary>
    public string ServerName { get; set; } = "";

    /// <summary>Largest request passed on (file uploads into rooms).</summary>
    public int MaxUploadMB { get; set; } = 100;

    /// <summary>Sign-in may name another homeserver; Falcon passes requests on to it too (https, public addresses only).</summary>
    public bool AllowOtherServers { get; set; } = true;

    /// <summary>
    /// A proxy for every request to Matrix servers, e.g. Tor: "socks5://127.0.0.1:9050" - then the
    /// Homeserver may be a .onion address, and a blocked or throttled route (Cloudflare in some
    /// countries) is avoided. Empty = direct.
    /// </summary>
    public string Proxy { get; set; } = "";

    /// <summary>Tor's SOCKS port on this machine (the system Tor service).</summary>
    public const string LocalTor = "socks5://127.0.0.1:9050";

    /// <summary>
    /// The proxy actually used: Matrix:Proxy, or Tor when the Homeserver is a .onion address (an
    /// onion can only be reached through Tor - and then nothing of MATRIX goes out directly).
    /// The name of the target goes to the proxy unresolved (SOCKS5 with a domain name), so DNS
    /// lookups do not leave through the local network either.
    /// </summary>
    public static string? EffectiveProxy(IConfiguration configuration)
    {
        if (configuration[$"{Section}:Proxy"] is { Length: > 0 } proxy && !string.IsNullOrWhiteSpace(proxy)) return proxy.Trim();
        return Uri.TryCreate(configuration[$"{Section}:Homeserver"], UriKind.Absolute, out var home) &&
               home.Host.EndsWith(".onion", StringComparison.OrdinalIgnoreCase)
            ? LocalTor
            : null;
    }
}

/// <summary>
/// MATRIX: a Matrix client inside Falcon (wwwroot/js/panels/matrix.js, matrix-js-sdk with its
/// Rust crypto). Messages are encrypted and decrypted in the browser; Falcon only passes the
/// requests on to the homeserver:
///
///   browser -> /api/matrix/hs/_matrix/client/... -> Falcon (MATRIX access) -> Homeserver
///
/// So the same page works on the home network, over Falcon's .onion and without any public
/// address for the homeserver, with no CORS set-up - and only Falcon users with the MATRIX
/// section reach the homeserver through it. Matrix itself still checks its own login.
/// </summary>
public sealed class MatrixModule : IFalconModule
{
    public string Id => "matrix";
    public string Title => "MATRIX";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<MatrixOptions>(configuration.GetSection(MatrixOptions.Section));
        var proxyUrl = MatrixOptions.EffectiveProxy(configuration);
        // BypassProxyOnLocal false + no bypass list: with a proxy set, everything goes through it.
        var proxy = proxyUrl is null ? null : new WebProxy(proxyUrl) { BypassProxyOnLocal = false };
        // This Falcon's own homeserver: through the proxy too - unless it is on this machine or in
        // the home network (127.0.0.1:8008 on the board): that never leaves the house, and Tor
        // could not reach it anyway. Other servers (matrix.org...) always go through the proxy.
        var ownProxy = proxy is not null && !OnThisNetwork(configuration[$"{MatrixOptions.Section}:Homeserver"]) ? proxy : null;
        services.AddHttpClient(nameof(MatrixModule), c => c.Timeout = TimeSpan.FromMinutes(5)) // /sync waits up to 30 s
            .ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
            {
                AllowAutoRedirect = false, // a redirect would be the browser's business, not Falcon's
                UseCookies = false,
                AutomaticDecompression = DecompressionMethods.None, // bytes pass through as they are
                Proxy = ownProxy,
                UseProxy = ownProxy is not null,
            });
        // Other homeservers (named at sign-in): the same, but it connects only to public addresses -
        // checked on every connection, after DNS, so a name that points (or later re-points) at
        // 127.0.0.1, the LAN or the board's own services is refused (no way into the home network).
        // With Matrix:Proxy (Tor) the proxy makes the connections; Tor itself refuses private addresses.
        services.AddHttpClient(ExternalClient, c => c.Timeout = TimeSpan.FromMinutes(5))
            .ConfigurePrimaryHttpMessageHandler(() => proxy is not null
                ? new SocketsHttpHandler
                {
                    AllowAutoRedirect = false,
                    UseCookies = false,
                    AutomaticDecompression = DecompressionMethods.None,
                    Proxy = proxy,
                    UseProxy = true,
                }
                : new SocketsHttpHandler
                {
                    AllowAutoRedirect = false,
                    UseCookies = false,
                    UseProxy = false,
                    AutomaticDecompression = DecompressionMethods.None,
                    ConnectCallback = ConnectPublicOnlyAsync,
                });
        services.AddSingleton<HomeserverDirectory>();
    }

    internal const string ExternalClient = nameof(MatrixModule) + ".External";

    /// <summary>The homeserver address is this machine or the home network (localhost, 127.x, 192.168.x...).</summary>
    private static bool OnThisNetwork(string? homeserver)
    {
        var url = string.IsNullOrWhiteSpace(homeserver) ? new MatrixOptions().Homeserver : homeserver;
        if (!Uri.TryCreate(url, UriKind.Absolute, out var home)) return false;
        if (home.IsLoopback || home.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase)) return true;
        return IPAddress.TryParse(home.Host.Trim('[', ']'), out var ip) && !HomeserverDirectory.IsPublic(ip);
    }

    private static async ValueTask<Stream> ConnectPublicOnlyAsync(SocketsHttpConnectionContext context, CancellationToken token)
    {
        var addresses = (await Dns.GetHostAddressesAsync(context.DnsEndPoint.Host, token))
            .Where(HomeserverDirectory.IsPublic)
            // IPv4 first: many homes have no working IPv6, and a dead IPv6 route only times out.
            .OrderBy(a => a.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork ? 0 : 1)
            .ToList();
        if (addresses.Count == 0) throw new HttpRequestException($"{context.DnsEndPoint.Host}: not a public address");

        Exception? last = null;
        foreach (var address in addresses)
        {
            var socket = new System.Net.Sockets.Socket(address.AddressFamily, System.Net.Sockets.SocketType.Stream, System.Net.Sockets.ProtocolType.Tcp) { NoDelay = true };
            try
            {
                using var attempt = CancellationTokenSource.CreateLinkedTokenSource(token);
                attempt.CancelAfter(TimeSpan.FromSeconds(5)); // then the next address
                await socket.ConnectAsync(new IPEndPoint(address, context.DnsEndPoint.Port), attempt.Token);
                return new System.Net.Sockets.NetworkStream(socket, ownsSocket: true);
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

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/matrix/config -> where the page's Matrix client talks to (always through Falcon).
        api.MapGet("/config", (IOptions<MatrixOptions> options) => new
        {
            baseUrl = "/api/matrix/hs", serverName = options.Value.ServerName, maxUploadMB = options.Value.MaxUploadMB,
            otherServers = options.Value.AllowOtherServers,
        });

        // GET /api/matrix/discover?server=matrix.org -> { baseUrl, serverName }: where the page's
        // client talks to for that server (this server's own homeserver, or /api/matrix/ext/...).
        api.MapGet("/discover", async (string? server, IOptions<MatrixOptions> options, HomeserverDirectory directory,
            CancellationToken token) =>
        {
            var own = options.Value.ServerName;
            var name = (server ?? "").Trim().ToLowerInvariant();
            if (name.Length == 0 || string.Equals(name, own, StringComparison.OrdinalIgnoreCase))
                return Results.Ok(new { baseUrl = "/api/matrix/hs", serverName = own });
            if (!options.Value.AllowOtherServers)
                return Results.Json(new { errcode = "M_FORBIDDEN", error = "Only this server's own Matrix server is allowed here" }, statusCode: 403);
            if (!directory.ValidName(name))
                return Results.Json(new { errcode = "M_INVALID_PARAM", error = "Not a server name" }, statusCode: 400);
            var found = await directory.ResolveAsync(name, token);
            return found is null
                ? Results.Json(new { errcode = "M_NOT_FOUND", error = $"No Matrix server found at {name}" }, statusCode: 404)
                : Results.Ok(new { baseUrl = $"/api/matrix/ext/{name}", serverName = name });
        });

        // Everything the Matrix client sends: /api/matrix/hs/_matrix/client/v3/sync, ...
        api.Map("/hs/{**path}", ProxyAsync);
        // The same for another homeserver: /api/matrix/ext/matrix.org/_matrix/client/v3/sync, ...
        api.Map("/ext/{server}/{**path}", ExternalProxyAsync);

        // POST /api/matrix/voice (body: a recording) -> the same sound as Opus in Ogg, or 204 when
        // that cannot be done here (no ffmpeg, busy): the page then sends the recording as it is.
        api.MapPost("/voice", VoiceAsync);
    }

    // ---------- voice messages ----------
    // Edge and Chrome record WebM only, which Element on phones (iOS above all) may not play; Ogg
    // plays everywhere. The recording is converted before it is encrypted - Falcon sees the sound
    // for these seconds, but Falcon is what serves this page's code anyway: no new party is trusted.
    // Nothing is kept: both files are deleted before the answer goes out.
    private const int MaxVoiceBytes = 40 * 1024 * 1024;

    private static async Task VoiceAsync(HttpContext http, VoiceCompressor compressor)
    {
        if (!compressor.Available) { http.Response.StatusCode = StatusCodes.Status204NoContent; return; }
        if (http.Request.ContentLength is > MaxVoiceBytes) { http.Response.StatusCode = StatusCodes.Status413PayloadTooLarge; return; }
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit) limit.MaxRequestBodySize = MaxVoiceBytes;

        var input = Path.Combine(Path.GetTempPath(), $"falcon-mxvoice-{Guid.NewGuid():N}.in");
        var output = Path.ChangeExtension(input, ".ogg");
        try
        {
            await using (var file = File.Create(input))
                await http.Request.Body.CopyToAsync(file, http.RequestAborted);
            var kbps = int.TryParse(http.Request.Query["kbps"], out var k) && VoiceCompressor.Bitrates.Contains(k) ? k : 32;
            if (!await compressor.ToOggAsync(input, output, kbps, "matrix voice message"))
            {
                http.Response.StatusCode = StatusCodes.Status204NoContent;
                return;
            }
            http.Response.ContentType = "audio/ogg";
            await http.Response.SendFileAsync(output, http.RequestAborted);
        }
        finally
        {
            foreach (var path in new[] { input, output })
                try { File.Delete(path); } catch (IOException) { /* gone already */ }
        }
    }

    // ---------- the pass-through ----------

    private const string Prefix = "/api/matrix/hs/";

    // Only the client and media APIs: no admin, federation or key-server endpoints.
    private static readonly string[] AllowedPaths = ["_matrix/client/", "_matrix/media/"];

    // Request headers passed on. Not the Falcon cookie, not X-Forwarded-*, nothing else.
    private static readonly string[] RequestHeaders =
        ["Authorization", "Accept", "Accept-Language", "If-None-Match", "If-Modified-Since", "Range"];

    // Response headers never passed back (hop-by-hop, cookies, server identity, CORS).
    private static readonly HashSet<string> DroppedResponseHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        "Connection", "Keep-Alive", "Transfer-Encoding", "Upgrade", "Proxy-Authenticate", "Trailer",
        "Set-Cookie", "Server", "Strict-Transport-Security", "Alt-Svc",
        "Access-Control-Allow-Origin", "Access-Control-Allow-Methods", "Access-Control-Allow-Headers",
        "Access-Control-Allow-Credentials", "Access-Control-Expose-Headers", "Access-Control-Max-Age",
    };

    // Media of these types may be shown in the page; anything else is a download.
    private static readonly string[] InlineMedia = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
        "audio/", "video/", "text/plain"];

    private static Task ProxyAsync(HttpContext http, IHttpClientFactory clients, IOptions<MatrixOptions> options,
        ILoggerFactory loggers) =>
        ForwardAsync(http, Prefix, new Uri(options.Value.Homeserver.TrimEnd('/') + "/"),
            clients.CreateClient(nameof(MatrixModule)), options.Value, loggers);

    private static async Task ExternalProxyAsync(HttpContext http, string server, IHttpClientFactory clients,
        IOptions<MatrixOptions> options, HomeserverDirectory directory, ILoggerFactory loggers)
    {
        var name = server.ToLowerInvariant();
        if (!options.Value.AllowOtherServers || !directory.ValidName(name))
        {
            await Error(http, StatusCodes.Status403Forbidden, "M_FORBIDDEN", "Not passed on by Falcon");
            return;
        }
        var home = await directory.ResolveAsync(name, http.RequestAborted);
        if (home is null)
        {
            await Error(http, StatusCodes.Status502BadGateway, "M_UNKNOWN", $"No Matrix server found at {name}");
            return;
        }
        await ForwardAsync(http, $"/api/matrix/ext/{server}/", home, clients.CreateClient(ExternalClient), options.Value, loggers);
    }

    private static async Task ForwardAsync(HttpContext http, string prefix, Uri home, HttpClient client,
        MatrixOptions options, ILoggerFactory loggers)
    {
        // The path exactly as the browser sent it (still URL-encoded: room IDs like !abc%3Aserver).
        var raw = http.Features.Get<IHttpRequestFeature>()?.RawTarget ?? "";
        var rest = raw.StartsWith(prefix, StringComparison.Ordinal) ? raw[prefix.Length..] : "";
        var pathPart = rest.Split('?', 2)[0];
        if (!AllowedPaths.Any(p => pathPart.StartsWith(p, StringComparison.Ordinal)) ||
            pathPart.Contains("..") || pathPart.Contains('\\') ||
            pathPart.Contains("%2e", StringComparison.OrdinalIgnoreCase) || pathPart.Contains("%5c", StringComparison.OrdinalIgnoreCase))
        {
            await Error(http, StatusCodes.Status404NotFound, "M_UNRECOGNIZED", "Not passed on by Falcon");
            return;
        }

        if (!Uri.TryCreate(home, rest, out var target) || target.Scheme != home.Scheme ||
            target.Host != home.Host || target.Port != home.Port)
        {
            await Error(http, StatusCodes.Status400BadRequest, "M_UNRECOGNIZED", "Bad path");
            return;
        }

        // Uploads into rooms (photos, files) can be bigger than Kestrel's default 30 MB.
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
            limit.MaxRequestBodySize = options.MaxUploadMB * 1024L * 1024;

        using var request = new HttpRequestMessage(new HttpMethod(http.Request.Method), target);
        var hasBody = !HttpMethods.IsGet(http.Request.Method) && !HttpMethods.IsHead(http.Request.Method) &&
                      !HttpMethods.IsOptions(http.Request.Method);
        if (hasBody)
        {
            request.Content = new StreamContent(http.Request.Body);
            if (http.Request.ContentType is { } type) request.Content.Headers.TryAddWithoutValidation("Content-Type", type);
            if (http.Request.ContentLength is { } length) request.Content.Headers.ContentLength = length;
        }
        foreach (var name in RequestHeaders)
            if (http.Request.Headers.TryGetValue(name, out var value))
                request.Headers.TryAddWithoutValidation(name, (IEnumerable<string>)value!);

        HttpResponseMessage response;
        try
        {
            response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, http.RequestAborted);
        }
        catch (OperationCanceledException) when (http.RequestAborted.IsCancellationRequested)
        {
            return; // the page went away (a /sync it no longer waits for)
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            loggers.CreateLogger<MatrixModule>().LogWarning("Matrix homeserver {Server} unreachable: {Message}", home, ex.Message);
            await Error(http, StatusCodes.Status502BadGateway, "M_UNKNOWN", "The Matrix server does not answer");
            return;
        }

        using (response)
        {
            http.Response.StatusCode = (int)response.StatusCode;
            foreach (var (name, values) in response.Headers.Concat(response.Content.Headers))
                if (!DroppedResponseHeaders.Contains(name))
                    http.Response.Headers[name] = values.ToArray();

            // Media is other people's files, served from Falcon's own address: it must never run
            // as a page here (an uploaded .html or .svg with a script). Sandboxed, no scripts,
            // and anything but plain pictures / sound / video / text is a download.
            if (pathPart.Contains("/media/", StringComparison.Ordinal))
            {
                http.Response.Headers.ContentSecurityPolicy =
                    "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";
                var type = response.Content.Headers.ContentType?.MediaType ?? "";
                if (!InlineMedia.Any(t => type.StartsWith(t, StringComparison.OrdinalIgnoreCase)))
                    http.Response.Headers.ContentDisposition = "attachment";
            }

            await response.Content.CopyToAsync(http.Response.Body, http.RequestAborted);
        }
    }

    /// <summary>An error in the shape Matrix clients expect.</summary>
    private static Task Error(HttpContext http, int status, string code, string message)
    {
        http.Response.StatusCode = status;
        return http.Response.WriteAsJsonAsync(new { errcode = code, error = message });
    }
}
