using System.Security.Claims;
using System.Text.RegularExpressions;
using Falcon.Data;
using Falcon.Infrastructure.Modules;
using Falcon.Modules.Chat;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.Identity;

namespace Falcon.Infrastructure.Auth;

public record LoginRequest(string UserName, string Password, bool RememberMe);

public record ModuleInfo(string Id, string Title);

public record MeResponse(
    string UserName, string? DisplayName, bool IsAdmin, IEnumerable<ModuleInfo> Modules,
    string? Theme, string? Language, string[] Perms, string? NickColor,
    string? TimeZone, string? ServerTimeZone, bool GuestChat);

/// <summary>Personal UI settings. A null field means "leave unchanged".</summary>
public record PreferencesRequest(string? Theme, string? Language, string? NickColor, string? TimeZone);

/// <summary>
/// Login, logout, "who am I" and personal preferences. Authentication uses a cookie:
/// the browser sends it automatically with every request, including the SignalR connection.
/// </summary>
public static partial class AuthEndpoints
{
    public const string LoginRateLimit = "login";

    public static readonly string[] Languages = ["en", "ru"];

    /// <summary>Name colours a user can pick ("default" = none). Each theme defines --nick-{id} in falcon.css.</summary>
    public static readonly string[] NickColors = ["default", "red", "orange", "yellow", "green", "teal", "cyan", "blue", "violet", "pink"];

    // Theme ids are defined in falcon.css; the server only checks the format.
    [GeneratedRegex("^[a-z0-9-]{1,32}$")]
    private static partial Regex ThemeIdRegex();

    /// <summary>
    /// The "who am I" data: also embedded into index.html (see PageShell), so the app
    /// doesn't need an extra round trip before it can draw the menu.
    /// </summary>
    public static async Task<MeResponse?> GetMeAsync(ClaimsPrincipal principal, UserManager<FalconUser> users, ServerSettings settings)
    {
        var user = await users.GetUserAsync(principal);
        if (user is null)
            return null;

        var modules = FalconModules.All
            .Where(m => FalconModules.CanAccess(principal, m))
            .Select(m => new ModuleInfo(m.Id, m.Title))
            .ToArray();

        // Extra rights (FalconPermissions) from the database, so a change by the admin shows at once.
        var isAdmin = principal.IsInRole(FalconRoles.Admin);
        var perms = isAdmin
            ? FalconPermissions.All.Select(p => p.Id).ToArray()
            : (await users.GetClaimsAsync(user)).Where(c => c.Type == FalconClaims.Permission).Select(c => c.Value).ToArray();

        return new MeResponse(
            user.UserName!, user.DisplayName, principal.IsInRole(FalconRoles.Admin), modules,
            user.Theme, user.Language, perms, user.NickColor,
            user.TimeZone, TimeZones.Server, settings.GuestChat);
    }

    public static void MapAuthEndpoints(this WebApplication app)
    {
        var auth = app.MapGroup("/api/auth");

        // POST /api/auth/login  { "userName": "...", "password": "...", "rememberMe": true }
        auth.MapPost("/login", async (LoginRequest req, HttpContext http, SignInManager<FalconUser> signIn,
            LoginGuard guard, ILoggerFactory loggers) =>
        {
            // Failed logins / lockouts go to the journal with the visitor's IP (the real one behind
            // Cloudflare, see Falcon:Forwarded:Port):  journalctl -u falcon | grep "Failed login"
            var log = loggers.CreateLogger("Falcon.Login");
            var ip = http.Connection.RemoteIpAddress?.ToString() ?? "?";
            if (string.IsNullOrWhiteSpace(req.UserName) || string.IsNullOrEmpty(req.Password))
                return ApiErrors.Problem("MissingCredentials", "Enter login and password",
                    StatusCodes.Status400BadRequest);

            var userName = req.UserName.Trim();
            // The name is typed by a stranger: no line breaks or other control characters in the
            // journal (they could fake extra log lines), and not endlessly long.
            var shownName = new string(userName.Where(c => !char.IsControl(c)).Take(64).ToArray());
            var locked = ApiErrors.Problem("LockedOut", "Too many attempts. Login is temporarily locked.",
                StatusCodes.Status423Locked);

            // 5 wrong passwords -> 15 minutes pause, counted per device (see LoginGuard).
            // While locked the password isn't even checked.
            if (guard.IsLocked(http.Request, userName))
            {
                log.LogWarning("Locked login attempt for {User} from {Ip}", shownName, ip);
                return locked;
            }

            var result = await signIn.PasswordSignInAsync(userName, req.Password, req.RememberMe,
                lockoutOnFailure: false);

            if (result.Succeeded)
            {
                guard.Succeeded(http, userName);
                return Results.NoContent();
            }
            if (result.IsLockedOut) // locked by hand / by the old per-account lockout
                return locked;

            guard.Failed(http.Request, userName);
            log.LogWarning("Failed login for {User} from {Ip}", shownName, ip);
            return ApiErrors.Problem("InvalidCredentials", "Invalid login or password",
                StatusCodes.Status401Unauthorized);
        })
        .AllowAnonymous()
        .RequireRateLimiting(LoginRateLimit);

        // POST /api/auth/logout
        auth.MapPost("/logout", async (SignInManager<FalconUser> signIn) =>
        {
            await signIn.SignOutAsync();
            return Results.NoContent();
        })
        .RequireAuthorization();

        // GET /api/auth/me - who is logged in, which sections they can open (the menu is built
        // from this) and their saved theme/language.
        auth.MapGet("/me", async (ClaimsPrincipal principal, UserManager<FalconUser> users, ServerSettings settings) =>
            await GetMeAsync(principal, users, settings) is { } me ? Results.Ok(me) : Results.Unauthorized())
        .RequireAuthorization();

        // PUT /api/auth/preferences  { "theme": "amber", "language": "ru" }
        // Available to every user, not only the admin.
        auth.MapPut("/preferences", async (PreferencesRequest req, ClaimsPrincipal principal, UserManager<FalconUser> users,
            FalconDbContext db, IHubContext<ChatHub> chatHub) =>
        {
            var user = await users.GetUserAsync(principal);
            if (user is null)
                return Results.Unauthorized();

            if (req.Theme is not null)
            {
                if (!ThemeIdRegex().IsMatch(req.Theme))
                    return ApiErrors.Problem("InvalidTheme", "Unknown theme", StatusCodes.Status400BadRequest);
                user.Theme = req.Theme;
            }

            if (req.Language is not null)
            {
                if (!Languages.Contains(req.Language))
                    return ApiErrors.Problem("InvalidLanguage", "Unsupported language", StatusCodes.Status400BadRequest);
                user.Language = req.Language;
            }

            if (req.TimeZone is not null)
            {
                // "falcon" = no choice of one's own: the zone of this machine.
                if (req.TimeZone is not ("falcon" or "device") && !TimeZones.Exists(req.TimeZone))
                    return ApiErrors.Problem("InvalidTimeZone", "Unknown time zone", StatusCodes.Status400BadRequest);
                user.TimeZone = req.TimeZone == "falcon" ? null : req.TimeZone;
            }

            var nickChanged = false;
            if (req.NickColor is not null)
            {
                if (!NickColors.Contains(req.NickColor))
                    return ApiErrors.Problem("InvalidColor", "Unknown colour", StatusCodes.Status400BadRequest);
                var color = req.NickColor == "default" ? null : req.NickColor;
                nickChanged = color != user.NickColor;
                user.NickColor = color;
            }

            var saved = await users.UpdateAsync(user);
            if (!saved.Succeeded) return ApiErrors.Identity(saved);
            // Everyone in the chat sees the new colour at once. Only for chat users: anyone else
            // would turn up in the chat's people list (invites, @mentions) of every open tab.
            if (nickChanged && (await ChatQueries.ChatUserIdsAsync(db)).Contains(user.Id))
                await chatHub.Clients.All.SendAsync("person", new ChatPersonDto(user.UserName!, user.DisplayName, user.NickColor));
            return Results.NoContent();
        })
        .RequireAuthorization();
    }
}
