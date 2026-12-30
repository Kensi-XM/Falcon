using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Falcon.Data;
using Falcon.Infrastructure.Auth;
using Microsoft.AspNetCore.Identity;
using Microsoft.Extensions.FileProviders;

namespace Falcon.Infrastructure.Web;

/// <summary>
/// Serves index.html and login.html prepared for slow links (Tor: every round trip ~1 s).
///
/// 1. Fingerprinted URLs: "/js/app.js" becomes "/js/app.k3j2h1.js". MapStaticAssets serves those
///    with "Cache-Control: immutable", so after the first visit the browser loads scripts and
///    styles from its cache without asking the server at all. A new deploy changes the
///    fingerprints, so updates are never stale. Modules import each other by their normal
///    names - an import map (inline, allowed by a CSP hash) points them to the fingerprinted files.
/// 2. modulepreload: all modules the page needs are requested at once instead of one level
///    of imports after another (app.js -> api.js -> i18n.js -> ...).
/// 3. index.html carries the user info (/api/auth/me) inline - one request fewer before the
///    menu appears; not logged in -> straight to the login page without loading the app.
///
/// In Development the fingerprints are off (files change without a rebuild there).
/// </summary>
public sealed partial class PageShell(IWebHostEnvironment env, ILogger<PageShell> logger)
{
    private const string MePlaceholder = "<!--falcon:me-->";

    private readonly Lock _lock = new();
    private Dictionary<string, Page>? _pages;

    private sealed record Page(string Html, string Csp);

    [GeneratedRegex("""(?:import|from)\s*\(?\s*['"](\.{1,2}/[^'"]+\.js)['"]""")]
    private static partial Regex StaticImportRegex();

    /// <summary>The templates live in Shell/ (outside wwwroot, so they are never served unprocessed).</summary>
    public static void MapPages(WebApplication app)
    {
        app.MapGet("/", (HttpContext http, PageShell shell, UserManager<FalconUser> users) =>
            shell.RenderAppAsync(http, users)).AllowAnonymous(); // sends to /login.html itself
        app.MapGet("/index.html", (HttpContext http, PageShell shell, UserManager<FalconUser> users) =>
            shell.RenderAppAsync(http, users)).AllowAnonymous(); // sends to /login.html itself
        app.MapGet("/login.html", (HttpContext http, PageShell shell, ServerSettings settings) =>
            shell.Render(http, "login.html", null, settings.GuestChat ? "front" : null))
            .AllowAnonymous();
    }

    private async Task<IResult> RenderAppAsync(HttpContext http, UserManager<FalconUser> users)
    {
        var me = http.User.Identity?.IsAuthenticated == true
            ? await AuthEndpoints.GetMeAsync(http.User, users, http.RequestServices.GetRequiredService<ServerSettings>())
            : null;
        if (me is null)
            return Results.Redirect("/login.html");

        // The default encoder escapes < > & ' so the JSON can't break out of the <script> block.
        var json = JsonSerializer.Serialize(me, JsonSerializerOptions.Web);
        return Render(http, "index.html", $"<script type=\"application/json\" id=\"falcon-me\">{json}</script>");
    }

    private IResult Render(HttpContext http, string file, string? inject, string? bodyClass = null)
    {
        var page = Pages()[file];
        http.Response.Headers.ContentSecurityPolicy = page.Csp;
        // The app page carries the user's data: never store it, so "Back" after logout can't show it.
        http.Response.Headers.CacheControl = inject is null ? "no-cache" : "no-store";
        var html = page.Html.Replace(MePlaceholder, inject ?? "");
        if (bodyClass is not null) // "front": the login on top and the guest chat under it
            html = html.Replace("<body class=\"terminal\">", $"<body class=\"terminal {bodyClass}\">");
        return Results.Content(html, "text/html; charset=utf-8");
    }

    private Dictionary<string, Page> Pages()
    {
        if (env.IsDevelopment())
            return Build(); // pick up edits right away
        lock (_lock)
            return _pages ??= Build();
    }

    private Dictionary<string, Page> Build() => new()
    {
        ["index.html"] = BuildPage("index.html", "/js/app.js"),
        ["login.html"] = BuildPage("login.html", "/js/login.js"),
    };

    private Page BuildPage(string file, string entry)
    {
        var web = env.WebRootFileProvider;
        var html = Read(env.ContentRootFileProvider, "Shell/" + file)
            ?? Read(new PhysicalFileProvider(AppContext.BaseDirectory), "Shell/" + file)
            ?? throw new FileNotFoundException("Shell/" + file);
        var assets = env.IsDevelopment() ? new Dictionary<string, string>() : LoadFingerprints();
        string Url(string path) => assets.GetValueOrDefault(path, path);

        // <script src="/js/x.js"> / <link href="/css/x.css"> -> fingerprinted URLs.
        foreach (var (path, fingerprinted) in assets)
            html = html.Replace($"\"{path}\"", $"\"{fingerprinted}\"");

        var head = new StringBuilder();
        string? importMapHash = null;

        // Import map: every JS module name -> its fingerprinted file (panels included).
        var modules = assets.Keys.Where(p => p.StartsWith("/js/") && p.EndsWith(".js")).ToList();
        if (modules.Count > 0)
        {
            var map = JsonSerializer.Serialize(new { imports = modules.ToDictionary(p => p, Url) });
            importMapHash = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(map)));
            head.Append("<script type=\"importmap\">").Append(map).Append("</script>\n");
        }

        // Preload the whole static import graph of the entry module (but not the entry itself:
        // it is already in the page and starts loading first).
        foreach (var module in ImportGraph(web, entry).Where(m => m != entry))
            head.Append("<link rel=\"modulepreload\" href=\"").Append(Url(module)).Append("\">\n");
        head.Append(MePlaceholder).Append('\n');

        html = html.Replace("</head>", head + "</head>");

        // 'wasm-unsafe-eval': compiling WebAssembly from Falcon's own files (the MATRIX section's
        // encryption, Rust compiled to WASM). It does not allow eval() or scripts from elsewhere.
        var scriptSrc = (importMapHash is null ? "'self'" : $"'self' 'sha256-{importMapHash}'") + " 'wasm-unsafe-eval'";
        var csp = SecurityHeaders.ContentSecurityPolicy.Replace("default-src 'self';",
            $"default-src 'self'; script-src {scriptSrc};");
        return new Page(html, csp);
    }

    /// <summary>Modules imported (directly or not) by the entry module, e.g. "/js/api.js".</summary>
    private static List<string> ImportGraph(IFileProvider web, string entry)
    {
        var seen = new List<string>();
        var queue = new Queue<string>([entry]);
        while (queue.TryDequeue(out var module))
        {
            if (seen.Contains(module) || Read(web, module) is not { } source)
                continue;
            seen.Add(module);
            var dir = module[..(module.LastIndexOf('/') + 1)];
            // Only string literals match: panels (import(`./panels/${id}.js`)) are loaded later.
            foreach (Match m in StaticImportRegex().Matches(source))
                queue.Enqueue(new Uri(new Uri("http://x" + dir), m.Groups[1].Value).AbsolutePath);
        }
        return seen;
    }

    /// <summary>
    /// "/js/app.js" -> "/js/app.k3j2h1.js", from the manifest that MapStaticAssets also uses
    /// (generated at build/publish time next to the app).
    /// </summary>
    private Dictionary<string, string> LoadFingerprints()
    {
        var result = new Dictionary<string, string>();
        var file = Path.Combine(AppContext.BaseDirectory, $"{env.ApplicationName}.staticwebassets.endpoints.json");
        if (!File.Exists(file))
        {
            logger.LogWarning("Static assets manifest not found ({File}); pages use plain URLs", file);
            return result;
        }

        using var doc = JsonDocument.Parse(File.ReadAllBytes(file));
        foreach (var ep in doc.RootElement.GetProperty("Endpoints").EnumerateArray())
        {
            var route = ep.GetProperty("Route").GetString()!;
            if (ep.GetProperty("Selectors").GetArrayLength() > 0 || route.EndsWith(".gz") || route.EndsWith(".br"))
                continue;
            string? label = null, fingerprint = null;
            foreach (var p in ep.GetProperty("EndpointProperties").EnumerateArray())
            {
                switch (p.GetProperty("Name").GetString())
                {
                    case "label": label = p.GetProperty("Value").GetString(); break;
                    case "fingerprint": fingerprint = p.GetProperty("Value").GetString(); break;
                }
            }
            if (label is not null && fingerprint is not null && label != route)
                result["/" + label] = "/" + route;
        }
        return result;
    }

    private static string? Read(IFileProvider files, string path)
    {
        var info = files.GetFileInfo(path);
        if (!info.Exists)
            return null;
        using var reader = new StreamReader(info.CreateReadStream());
        return reader.ReadToEnd();
    }
}

/// <summary>Security headers shared by the middleware in Program.cs and PageShell.</summary>
public static class SecurityHeaders
{
    public const string ContentSecurityPolicy =
        // media-src blob: = listening to a just-recorded voice message before sending it, and MATRIX
        // audio/video; img-src blob: = MATRIX pictures (decrypted in the page, shown from memory).
        // A blob: URL can only be made by this page itself.
        "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; " +
        "connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
}
