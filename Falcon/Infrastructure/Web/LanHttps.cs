using System.Net;

namespace Falcon.Infrastructure.Web;

/// <summary>
/// HTTPS for the home network.
///
/// Kestrel listens on two ports: plain HTTP (needed by Tor, which connects from 127.0.0.1 and
/// already encrypts the whole way) and HTTPS with a certificate from Falcon's own local CA
/// (see deploy/setup-https.sh). With Falcon:Https:Port set, plain HTTP from any other address
/// is redirected to HTTPS, so nothing on the Wi-Fi travels in clear text.
///
/// The CA certificate is public and is served at /falcon-ca.crt (also over HTTP) so phones
/// can download and install it; compare its fingerprint with the one setup-https.sh prints.
/// </summary>
public static class LanHttps
{
    public const string CaCertPath = "/falcon-ca.crt";

    public static void UseLanHttps(this WebApplication app)
    {
        var port = app.Configuration.GetValue("Falcon:Https:Port", 0);
        var caFile = app.Configuration["Falcon:Https:CaCertPath"];
        if (port <= 0) return;

        app.Use(async (context, next) =>
        {
            var request = context.Request;

            if (!string.IsNullOrEmpty(caFile) && request.Path.Equals(CaCertPath, StringComparison.OrdinalIgnoreCase))
            {
                if (!File.Exists(caFile)) { context.Response.StatusCode = 404; return; }
                context.Response.ContentType = "application/x-x509-ca-cert";
                context.Response.Headers.ContentDisposition = "attachment; filename=falcon-ca.crt";
                context.Response.Headers.CacheControl = "no-cache";
                await context.Response.SendFileAsync(caFile);
                return;
            }

            if (request.IsHttps || IsLocal(context.Connection.RemoteIpAddress))
            {
                await next();
                return;
            }

            // 308 keeps the method (a POST stays a POST).
            var target = $"https://{new HostString(request.Host.Host, port)}{request.PathBase}{request.Path}{request.QueryString}";
            context.Response.StatusCode = StatusCodes.Status308PermanentRedirect;
            context.Response.Headers.Location = target;
            context.Response.Headers.CacheControl = "no-store"; // the port may change later
        });
    }

    // Tor (and anything else on the board itself) connects from loopback.
    private static bool IsLocal(IPAddress? ip) => ip is not null && IPAddress.IsLoopback(ip);
}
