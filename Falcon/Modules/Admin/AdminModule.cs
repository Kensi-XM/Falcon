using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Admin;

public record UserDto(string Id, string UserName, string? DisplayName, bool IsAdmin, bool IsLockedOut, string[] Modules);
public record CreateUserRequest(string UserName, string? DisplayName, string Password, string[]? Modules);
public record SetModulesRequest(string[]? Modules);
public record SetPasswordRequest(string Password);

/// <summary>
/// User management. There is no public sign-up - only the admin creates accounts.
/// Section access is stored as "falcon:module" claims.
/// </summary>
public sealed class AdminModule : IFalconModule
{
    public string Id => "admin";
    public string Title => "USERS";
    public ModuleAccess Access => ModuleAccess.AdminOnly;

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

        api.MapPut("/users/{id}/password", async (string id, SetPasswordRequest req, UserManager<FalconUser> users) =>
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
    }

    /// <summary>Syncs the user's claims with the checked boxes.</summary>
    private static async Task SetModules(UserManager<FalconUser> users, FalconUser user, IEnumerable<string> wanted)
    {
        var allowed = FalconModules.Grantable.Select(m => m.Id).ToHashSet();
        var target = wanted.Where(allowed.Contains).ToHashSet();

        var current = (await users.GetClaimsAsync(user)).Where(c => c.Type == FalconClaims.Module).ToList();

        var toRemove = current.Where(c => !target.Contains(c.Value)).ToList();
        if (toRemove.Count > 0) await users.RemoveClaimsAsync(user, toRemove);

        var toAdd = target.Except(current.Select(c => c.Value))
            .Select(id => new Claim(FalconClaims.Module, id)).ToList();
        if (toAdd.Count > 0) await users.AddClaimsAsync(user, toAdd);
    }

    private static async Task<UserDto> ToDto(UserManager<FalconUser> users, FalconUser u)
    {
        var modules = (await users.GetClaimsAsync(u))
            .Where(c => c.Type == FalconClaims.Module).Select(c => c.Value).Order().ToArray();
        return new UserDto(u.Id, u.UserName!, u.DisplayName,
            await users.IsInRoleAsync(u, FalconRoles.Admin), await users.IsLockedOutAsync(u), modules);
    }
}
