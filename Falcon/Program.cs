using System.Threading.RateLimiting;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Cli;
using Falcon.Infrastructure.History;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Falcon.Infrastructure.Web;
using Falcon.Modules.Guest;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

// =====================================================================
// 1. BUILDER: register services (what the app CAN do).
// =====================================================================
// Console commands ("falcon passwd NAME", "falcon users"...): the same settings and database,
// no web server (Infrastructure/Cli/FalconCli.cs).
var cli = FalconCli.Parse(args);
if (cli is not null) args = [];

var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    // Settings (appsettings.json) and page templates are looked up in the current folder. Started
    // from anywhere else - a Windows service starts in C:\Windows\System32, or "./opt/falcon/Falcon"
    // from a home folder - they are next to the program instead. ("dotnet run" in the project
    // folder and an explicit --contentRoot stay as they are.)
    ContentRootPath = File.Exists(Path.Combine(Directory.GetCurrentDirectory(), "appsettings.json")) ||
                      args.Any(a => a.StartsWith("--contentRoot", StringComparison.OrdinalIgnoreCase))
        ? null
        : AppContext.BaseDirectory,
});

// The settings file of an installed Falcon (Linux: /etc/falcon/falcon.conf, see install.sh),
// named by FALCON_CONFIG. Plain "Key = value" lines, keys as in appsettings.json with ":"
// between levels, e.g.  Falcon:Modules:Chat = true. It comes after appsettings.json and before
// environment variables: those still win (secrets in falcon.env, older installs).
if (Environment.GetEnvironmentVariable("FALCON_CONFIG") is { Length: > 0 } confFile)
{
    var sources = builder.Configuration.Sources;
    var envAt = sources.ToList().FindIndex(s =>
        s is Microsoft.Extensions.Configuration.EnvironmentVariables.EnvironmentVariablesConfigurationSource { Prefix: null or "" });
    builder.Configuration.AddIniFile(confFile, optional: true, reloadOnChange: false);
    if (envAt >= 0)
    {
        var ini = sources[^1];
        sources.RemoveAt(sources.Count - 1);
        sources.Insert(envAt, ini);
    }
}
if (cli is not null) builder.Logging.ClearProviders(); // console commands print their own lines

// Stop quickly: by default the host waits 30 s for open connections (chat WebSockets never
// close by themselves), while systemd on Armbian kills the process after 10 s - every update
// ended with SIGKILL. 5 s is enough to finish requests and close the database cleanly.
builder.Services.Configure<HostOptions>(o => o.ShutdownTimeout = TimeSpan.FromSeconds(5));

// Folder for the database and encryption keys (Falcon:DataDirectory in appsettings.json).
var dataDir = Path.GetFullPath(Path.Combine(
    builder.Environment.ContentRootPath,
    builder.Configuration["Falcon:DataDirectory"] ?? "App_Data"));
Directory.CreateDirectory(dataDir);

// Runs as a system service: systemd on Linux (Type=notify, journal-friendly logs) or a Windows
// service (deploy/windows/install.ps1). Each does nothing when started from a console.
builder.Services.AddSystemd();
builder.Services.AddWindowsService(o => o.ServiceName = "Falcon");

// Uploaded files (FILES module and chat attachments). Location and limits: "Files" in appsettings.json.
builder.Services.AddSingleton(new FalconPaths(dataDir));
builder.Services.Configure<FilesOptions>(builder.Configuration.GetSection(FilesOptions.Section));
builder.Services.AddSingleton<FileStorage>();
builder.Services.AddHostedService<FileCleanupService>();
builder.Services.AddHostedService<AudioScanService>(); // tags of audio uploaded before tags were read
builder.Services.AddSingleton<VoiceCompressor>();     // voice messages from recorder apps -> small Opus (ffmpeg)
builder.Services.AddSingleton<ServerSettings>();      // switches an admin changes in Falcon (USERS -> SERVER)

builder.Services.AddSingleton<GuestChat>();           // the open chat on the login page (off by default)

// Measurements kept for good (CHARGER, AIR_MONITOR): history.db. Registered before the modules,
// so it stops after them and still writes what they hand over while stopping.
builder.Services.AddSingleton<HistoryStore>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<HistoryStore>());

// SQLite database: a single file, no separate DB server - ideal for a 2 GB board.
builder.Services.AddDbContext<FalconDbContext>(options =>
    options.UseSqlite($"Data Source={Path.Combine(dataDir, "falcon.db")}"));

// Keys that encrypt the auth cookie. Stored on disk so that users
// stay logged in after a service restart.
builder.Services.AddDataProtection()
    .SetApplicationName("Falcon")
    .PersistKeysToFileSystem(new DirectoryInfo(Path.Combine(dataDir, "keys")));

// ASP.NET Identity: users, password hashing, roles.
// Failed-login lockout is done by LoginGuard (per device), not by Identity (per account).
builder.Services
    .AddIdentity<FalconUser, IdentityRole>(options =>
    {
        // Length matters more than character classes (NIST guidance); LoginGuard stops brute force.
        options.Password.RequiredLength = 12;
        options.Password.RequireNonAlphanumeric = false;
        options.Password.RequireUppercase = false;
        options.Password.RequireLowercase = false;
        options.Password.RequireDigit = false;
        options.User.RequireUniqueEmail = false;
    })
    .AddEntityFrameworkStores<FalconDbContext>();

// Re-read the user's claims from the database every minute, so permission
// changes made in the admin panel apply without logging out.
builder.Services.Configure<SecurityStampValidatorOptions>(o => o.ValidationInterval = TimeSpan.FromMinutes(1));

builder.Services.ConfigureApplicationCookie(options =>
{
    options.Cookie.Name = "falcon.auth";
    options.Cookie.HttpOnly = true;                          // not readable from JavaScript
    // Lax: still no cookie on cross-site POSTs / WebSockets (CSRF), but a link to Falcon from a
    // messenger opens logged in (Strict showed the login page after such a link).
    options.Cookie.SameSite = SameSiteMode.Lax;
    options.Cookie.SecurePolicy = CookieSecurePolicy.SameAsRequest; // Tor = http, Cloudflare = https
    options.ExpireTimeSpan = TimeSpan.FromDays(14);
    options.SlidingExpiration = true;
    options.LoginPath = "/login.html";

    // For API and SignalR return plain status codes instead of redirecting to the login page.
    static bool IsApi(HttpRequest r) => r.Path.StartsWithSegments("/api") || r.Path.StartsWithSegments("/hubs");
    options.Events.OnRedirectToLogin = ctx =>
    {
        if (IsApi(ctx.Request)) ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
        else ctx.Response.Redirect(ctx.RedirectUri);
        return Task.CompletedTask;
    };
    options.Events.OnRedirectToAccessDenied = ctx =>
    {
        ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
        return Task.CompletedTask;
    };
});

// Login brute-force protection: at most 10 attempts per minute per IP - or per known device.
// Behind Tor every request comes from 127.0.0.1; without the device split a stranger could
// use up the limit for everyone (see LoginGuard.cs).
builder.Services.AddSingleton<LoginGuard>();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.AddPolicy(AuthEndpoints.LoginRateLimit, ctx =>
        RateLimitPartition.GetFixedWindowLimiter(
            ctx.RequestServices.GetRequiredService<LoginGuard>().RateLimitKey(ctx),
            _ => new FixedWindowRateLimiterOptions { PermitLimit = 10, Window = TimeSpan.FromMinutes(1) }));
});

// Cloudflare Tunnel: cloudflared connects from 127.0.0.1 and passes the visitor's IP and "https"
// in X-Forwarded-For / X-Forwarded-Proto. They are trusted ONLY on the tunnel's port
// (Falcon:Forwarded:Port, 0 = off). Tor has a port of its own (5081): it also connects from
// 127.0.0.1 but passes on whatever the visitor sent, so trusting it would let anyone fake an
// IP and get around the login limits. The LAN HTTPS port (5443) sees real addresses anyway.
var forwardedPort = builder.Configuration.GetValue("Falcon:Forwarded:Port", 0);
builder.Services.Configure<ForwardedHeadersOptions>(o =>
{
    o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    o.ForwardLimit = 1; // only the last address - the one Cloudflare added (KnownProxies: loopback)
    // A proxy that is not on this machine (Docker: nginx / Caddy in another container) connects
    // from its own address: Falcon:Forwarded:Networks = ["172.16.0.0/12"] trusts it as well.
    foreach (var network in builder.Configuration.GetSection("Falcon:Forwarded:Networks").Get<string[]>() ?? [])
        o.KnownIPNetworks.Add(System.Net.IPNetwork.Parse(network));
});

// No "Server: Kestrel" in responses (nothing to tell scanners).
builder.WebHost.ConfigureKestrel(o => o.AddServerHeader = false);

builder.Services.AddProblemDetails(); // errors are returned as standard JSON
// SignalR + re-checking access of open connections every minute (see HubAccess.cs).
builder.Services.AddSingleton<HubConnectionRegistry>();
builder.Services.AddSignalR(o => o.AddFilter<HubAccessFilter>());
builder.Services.AddHostedService<HubAccessWatchdog>();

// Every module (WLED, air sensor, chat, ...) registers its own services here.
builder.Services.AddFalconModules(builder.Configuration);

// index.html / login.html tuned for slow links (Tor): cached assets, preloads, inline user info.
builder.Services.AddSingleton<PageShell>();

// =====================================================================
// 2. APP: the request pipeline (the order of the middleware matters!).
// =====================================================================
var app = builder.Build();

if (cli is not null)
{
    Environment.ExitCode = await FalconCli.RunAsync(app.Services, cli, dataDir);
    return;
}

await DbInitializer.InitializeAsync(app.Services, app.Configuration, app.Logger);

// LAN: plain HTTP from another device -> HTTPS (see LanHttps.cs). Before the forwarded headers,
// so it judges the real connection (cloudflared = 127.0.0.1 is never redirected).
app.UseLanHttps();

// Visitor IP / https from cloudflared - on the tunnel port only (see above).
if (forwardedPort > 0)
    app.UseWhen(ctx => ctx.Connection.LocalPort == forwardedPort, branch => branch.UseForwardedHeaders());

if (!app.Environment.IsDevelopment())
    app.UseExceptionHandler();

// Basic security headers for every response.
app.Use(async (context, next) =>
{
    var h = context.Response.Headers;
    h.XContentTypeOptions = "nosniff";
    h.XFrameOptions = "DENY";
    h["Referrer-Policy"] = "no-referrer";
    // Only Falcon itself may use the microphone (voice messages); no camera, location etc.
    h["Permissions-Policy"] = "camera=(), microphone=(self), geolocation=(), payment=(), usb=()";
    h.ContentSecurityPolicy = SecurityHeaders.ContentSecurityPolicy;
    // Fonts never change (a new version would get a new file name): let the browser keep them
    // instead of re-checking on every visit - each check costs a round trip over Tor.
    if (context.Request.Path.Value?.EndsWith(".woff2") == true)
        context.Response.OnStarting(() =>
        {
            context.Response.Headers.CacheControl = "public, max-age=31536000, immutable";
            return Task.CompletedTask;
        });
    await next();
});

app.UseRouting();
app.UseAuthentication(); // who is it? (reads the cookie)
app.UseAuthorization();  // are they allowed? (checks policies)
app.UseRateLimiter();

// Static files from wwwroot (HTML, CSS, JS, fonts) - pre-compressed at build time (gzip/brotli).
app.MapStaticAssets().AllowAnonymous(); // public: no data in them (everything else needs a login)
PageShell.MapPages(app);  // /, /index.html, /login.html (see PageShell.cs)

app.MapAuthEndpoints();   // /api/auth/login, /logout, /me
app.MapUploadEndpoints(); // /api/uploads (chunked file upload)
app.MapGuestEndpoints();  // /api/guest (no login; 404 unless an admin opened the guest chat)
app.MapFalconModules();   // /api/{module}/..., /hubs/...

app.Run();
