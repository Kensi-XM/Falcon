using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Falcon.Modules.Chat;
using Falcon.Modules.Guest;
using Falcon.Modules.Matrix;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Admin;

public record UserDto(string Id, string UserName, string? DisplayName, bool IsAdmin, bool IsLockedOut, string[] Modules, string[] Perms);
public record SetPermsRequest(string[]? Perms);
public record CreateUserRequest(string UserName, string? DisplayName, string Password, string[]? Modules);
public record SetModulesRequest(string[]? Modules);
public record SetPasswordRequest(string Password);
public record ServerSettingsDto(bool PushEnabled, int PushDevices, bool GuestChat);
public record SetServerRequest(bool? PushEnabled, bool? GuestChat);
public record SetMatrixRequest(string? Homeserver, string? ServerName, bool? AllowOtherServers, string? Proxy, string? Password);

/// <summary>
/// User management. There is no public sign-up - only the admin creates accounts.
/// Section access is stored as "falcon:module" claims.
/// </summary>
public sealed class AdminModule : IFalconModule
{
    public string Id => "admin";
    public string Title => "USERS";
    public ModuleAccess Access => ModuleAccess.AdminOnly;
    public bool CanDisable => false; // without it nobody could manage users

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // Sections that can be granted via checkboxes.
        api.MapGet("/modules", () =>
            FalconModules.Grantable.Select(m => new ModuleInfo(m.Id, m.Title)));

        api.MapGet("/users", async (UserManager<FalconUser> users) =>
        {
            var list = new List<UserDto>();
            foreach (var u in await users.Users.OrderBy(u => u.UserName).ToListAsync())
                list.Add(await ToDto(users, u));
            return list;
        });

        api.MapPost("/users", async (CreateUserRequest req, UserManager<FalconUser> users) =>
        {
            var user = new FalconUser
            {
                UserName = req.UserName?.Trim(),
                DisplayName = string.IsNullOrWhiteSpace(req.DisplayName) ? req.UserName?.Trim() : req.DisplayName.Trim(),
            };

            var created = await users.CreateAsync(user, req.Password ?? "");
            if (!created.Succeeded) return ApiErrors.Identity(created);

            await SetModules(users, user, req.Modules ?? []);
            return Results.Created($"/api/admin/users/{user.Id}", await ToDto(users, user));
        });

        api.MapPut("/users/{id}/modules", async (string id, SetModulesRequest req, UserManager<FalconUser> users) =>
        {
            var user = await users.FindByIdAsync(id);
            if (user is null) return Results.NotFound();

            await SetModules(users, user, req.Modules ?? []); // null = no sections
            return Results.Ok(await ToDto(users, user));
        });

        // Extra rights (checkboxes next to the sections), e.g. deleting other people's chat messages.
        api.MapGet("/permissions", () =>
            FalconPermissions.All.Select(p => new ModuleInfo(p.Id, p.Title)));

        api.MapPut("/users/{id}/perms", async (string id, SetPermsRequest req, UserManager<FalconUser> users) =>
        {
            var user = await users.FindByIdAsync(id);
            if (user is null) return Results.NotFound();

            await SyncClaims(users, user, FalconClaims.Permission,
                FalconPermissions.All.Select(p => p.Id), req.Perms ?? []);
            return Results.Ok(await ToDto(users, user));
        });

        api.MapPut("/users/{id}/password", async (string id, SetPasswordRequest req, UserManager<FalconUser> users, FalconDbContext db) =>
        {
            var user = await users.FindByIdAsync(id);
            if (user is null) return Results.NotFound();

            // Validate the new password first so the user is never left without one.
            foreach (var validator in users.PasswordValidators)
            {
                var check = await validator.ValidateAsync(users, user, req.Password);
                if (!check.Succeeded) return ApiErrors.Identity(check);
            }

            await users.RemovePasswordAsync(user);
            await users.AddPasswordAsync(user, req.Password);
            await users.SetLockoutEndDateAsync(user, null);
            await users.ResetAccessFailedCountAsync(user);
            // A new password closes every session; push notifications are a session too - whoever
            // had this account on their device must not keep getting its messages.
            await db.PushSubscriptions.Where(s => s.UserId == user.Id).ExecuteDeleteAsync();
            return Results.NoContent();
        });

        api.MapDelete("/users/{id}", async (string id, ClaimsPrincipal me, UserManager<FalconUser> users,
            FalconDbContext db, FileStorage storage) =>
        {
            var user = await users.FindByIdAsync(id);
            if (user is null) return Results.NotFound();
            if (user.Id == users.GetUserId(me))
                return ApiErrors.Problem("CannotDeleteSelf", "You cannot delete yourself", StatusCodes.Status400BadRequest);

            var deleted = await users.DeleteAsync(user);
            if (!deleted.Succeeded) return ApiErrors.Identity(deleted);

            // Personal files and unfinished uploads of the deleted user would be unreachable - remove them.
            // Shared files and sent chat attachments stay, others may still need them.
            var orphans = await db.Files
                .Where(f => f.OwnerId == id && (f.Scope == FileScope.Personal || f.Status == FileStatus.Uploading ||
                                                (f.Scope == FileScope.Chat && f.ChatMessageId == null)))
                .ToListAsync();
            db.Files.RemoveRange(orphans);
            await db.SaveChangesAsync();
            foreach (var f in orphans) storage.DeleteData(f.Id);

            return Results.NoContent();
        });

        // ---------- SERVER: switches for the whole server (ServerSettings.cs) ----------

        // GET /api/admin/server -> { pushEnabled, pushDevices, guestChat }
        api.MapGet("/server", async (ServerSettings settings, FalconDbContext db) =>
            new ServerSettingsDto(settings.PushEnabled, await db.PushSubscriptions.CountAsync(), settings.GuestChat));

        // PUT /api/admin/server { pushEnabled } - off: Falcon stops contacting the push services
        // at once and forgets every device subscription (on again, each device subscribes anew
        // on its next visit if its system notifications are still on).
        api.MapPut("/server", async (SetServerRequest req, ServerSettings settings, FalconDbContext db, ClaimsPrincipal me,
            IHubContext<ChatHub> chatHub, ILogger<AdminModule> logger) =>
        {
            if (req.PushEnabled is bool push && push != settings.PushEnabled)
            {
                settings.SetPushEnabled(push);
                var removed = push ? 0 : await db.PushSubscriptions.ExecuteDeleteAsync();
                logger.LogInformation("Push notifications switched {State} by {User} ({Removed} device subscriptions removed)",
                    push ? "on" : "off", me.Identity?.Name, removed);
                // Open pages learn it at once: a page that left notifications to push would
                // otherwise stay silent until reloaded (notify.js serverPushChanged).
                await chatHub.Clients.All.SendAsync("pushSwitch", push);
            }
            if (req.GuestChat is bool guest && guest != settings.GuestChat)
            {
                settings.SetGuestChat(guest);
                logger.LogInformation("Guest chat {State} by {User}", guest ? "opened" : "closed", me.Identity?.Name);
            }
            return new ServerSettingsDto(settings.PushEnabled, await db.PushSubscriptions.CountAsync(), settings.GuestChat);
        });

        // The guest chat on the login page (Modules/Guest): read and tidy up, also while it is closed.
        api.MapGet("/guest", (GuestChat chat) => chat.All());
        api.MapDelete("/guest/{id:long}", (long id, GuestChat chat) => chat.Delete(id) ? Results.NoContent() : Results.NotFound());
        api.MapPost("/guest/ban/{tag:regex(^[0-9a-f]{{6}}$)}", (string tag, GuestChat chat) => { chat.Ban(tag); return Results.NoContent(); });
        api.MapDelete("/guest", (GuestChat chat) => { chat.Clear(); return Results.NoContent(); });

        // ---------- SERVER -> MATRIX (MatrixRuntime.cs; only when the MATRIX section is on) ----------

        // GET /api/admin/matrix -> the values in effect, what an admin changed, and the defaults.
        api.MapGet("/matrix", (IServiceProvider services) =>
            services.GetService<MatrixRuntime>() is { } matrix ? Results.Ok(MatrixDto(matrix)) : Results.NotFound());

        // PUT /api/admin/matrix { homeserver, serverName, allowOtherServers, proxy } - applied at
        // once. Empty homeserver / serverName and a missing proxy = the settings file's value;
        // proxy "" = no proxy on purpose.
        // These settings decide where every user's Matrix password and access token go, so saving
        // asks for the admin's own password again (like sudo): an admin session left open or
        // stolen is not enough to send everyone's Matrix sign-ins elsewhere. Wrong passwords
        // count towards the same lock as the login page (LoginGuard).
        api.MapPut("/matrix", async (SetMatrixRequest req, IServiceProvider services, HttpContext http,
            UserManager<FalconUser> users, LoginGuard guard, ILogger<AdminModule> logger) =>
        {
            if (services.GetService<MatrixRuntime>() is not { } matrix) return Results.NotFound();
            var user = await users.GetUserAsync(http.User);
            if (user is null) return Results.Unauthorized();
            var name = user.UserName ?? "";
            var ip = http.Connection.RemoteIpAddress?.ToString() ?? "?";
            if (guard.IsLocked(http.Request, name))
                return ApiErrors.Problem("LockedOut", "Too many attempts. Temporarily locked.", StatusCodes.Status423Locked);
            if (string.IsNullOrEmpty(req.Password) || !await users.CheckPasswordAsync(user, req.Password))
            {
                guard.Failed(http.Request, name);
                logger.LogWarning("Matrix settings: wrong password for {User} from {Ip}", name, ip);
                return ApiErrors.Problem("WrongPassword", "Wrong password", StatusCodes.Status403Forbidden);
            }

            var error = matrix.Save(new MatrixRuntime.Saved(req.Homeserver, req.ServerName, req.AllowOtherServers, req.Proxy));
            if (error is not null) return ApiErrors.Problem(error, error, 400);
            logger.LogWarning("Matrix settings changed by {User} from {Ip}: homeserver {Home}, proxy {Proxy}, other servers {Others}",
                name, ip, matrix.Current.Homeserver, matrix.OverTor ? matrix.Current.Proxy : "none", matrix.Current.AllowOtherServers);
            return Results.Ok(MatrixDto(matrix));
        });

        // POST /api/admin/matrix/check -> does the own homeserver answer, and the proxy (Tor)?
        api.MapPost("/matrix/check", async (IServiceProvider services, CancellationToken token) =>
        {
            if (services.GetService<MatrixRuntime>() is not { } matrix) return Results.NotFound();
            string homeserver;
            var started = DateTime.UtcNow;
            try
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
                timeout.CancelAfter(TimeSpan.FromSeconds(matrix.OwnDirect ? 10 : 60));
                var url = new Uri(new Uri(matrix.Current.Homeserver.TrimEnd('/') + "/"), "_matrix/client/versions");
                using var res = await matrix.Own.GetAsync(url, timeout.Token);
                homeserver = res.IsSuccessStatusCode ? "ok" : $"HTTP {(int)res.StatusCode}";
            }
            catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException)
            {
                homeserver = ex is OperationCanceledException ? "timeout" : ex.Message;
            }
            var ms = (int)(DateTime.UtcNow - started).TotalMilliseconds;
            return Results.Ok(new { homeserver, homeserverMs = ms, proxy = await matrix.CheckProxyAsync(token) });
        });
    }

    private static object MatrixDto(MatrixRuntime matrix) => new
    {
        homeserver = matrix.Current.Homeserver,
        serverName = matrix.Current.ServerName,
        allowOtherServers = matrix.Current.AllowOtherServers,
        proxy = matrix.Current.Proxy,           // in effect ("" = none)
        ownDirect = matrix.OwnDirect,            // the own homeserver is reached without the proxy
        overrides = matrix.Overrides,            // what was changed here (null = the settings file's)
        defaults = new
        {
            homeserver = matrix.Defaults.Homeserver,
            serverName = matrix.Defaults.ServerName,
            allowOtherServers = matrix.Defaults.AllowOtherServers,
            proxy = matrix.Defaults.Proxy,
        },
        localTor = MatrixOptions.LocalTor,
    };

    /// <summary>Syncs the user's claims with the checked boxes.</summary>
    private static Task SetModules(UserManager<FalconUser> users, FalconUser user, IEnumerable<string> wanted) =>
        SyncClaims(users, user, FalconClaims.Module, FalconModules.Grantable.Select(m => m.Id), wanted);

    /// <summary>Makes the user's claims of one type match the checked boxes (unknown values are ignored).</summary>
    private static async Task SyncClaims(UserManager<FalconUser> users, FalconUser user, string type,
        IEnumerable<string> allowedValues, IEnumerable<string> wanted)
    {
        var allowed = allowedValues.ToHashSet();
        var target = wanted.Where(allowed.Contains).ToHashSet();

        // Only the boxes shown are touched: access to a module that is switched off right now
        // stays, so switching it back on later gives everyone their access back.
        var current = (await users.GetClaimsAsync(user)).Where(c => c.Type == type && allowed.Contains(c.Value)).ToList();

        var toRemove = current.Where(c => !target.Contains(c.Value)).ToList();
        if (toRemove.Count > 0) await users.RemoveClaimsAsync(user, toRemove);

        var toAdd = target.Except(current.Select(c => c.Value))
            .Select(id => new Claim(type, id)).ToList();
        if (toAdd.Count > 0) await users.AddClaimsAsync(user, toAdd);
    }

    private static async Task<UserDto> ToDto(UserManager<FalconUser> users, FalconUser u)
    {
        var claims = await users.GetClaimsAsync(u);
        string[] Of(string type) => claims.Where(c => c.Type == type).Select(c => c.Value).Order().ToArray();
        return new UserDto(u.Id, u.UserName!, u.DisplayName,
            await users.IsInRoleAsync(u, FalconRoles.Admin), await users.IsLockedOutAsync(u),
            Of(FalconClaims.Module), Of(FalconClaims.Permission));
    }
}
