using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.Identity;

namespace Falcon.Modules.Dashboard;

/// <summary>
/// Main panel: QUICK_ACTIONS, RESOURCE_MONITOR, KERNEL_LOG.
/// Available to every logged-in user; RESOURCE_MONITOR (what the server is, how loaded it is)
/// only to admins and users with the "dashboard.monitor" right (USERS).
/// This is the simplest example of a module with an API endpoint.
/// </summary>
public sealed class DashboardModule : IFalconModule
{
    public string Id => "dashboard";
    public string Title => "DASHBOARD";
    public ModuleAccess Access => ModuleAccess.AnyUser;
    public bool CanDisable => false; // the start page

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/dashboard/status  ->  JSON with the server state.
        // Minimal API: the lambda returns an object and ASP.NET serializes it to JSON.
        // The right is read from the database on every call: taking it away works at once.
        api.MapGet("/status", async (ClaimsPrincipal me, UserManager<FalconUser> users, FileStorage storage) =>
        {
            if (!await CanSeeMonitorAsync(me, users))
                return ApiErrors.Problem("NoMonitorRight", "Not allowed to see the resource monitor", StatusCodes.Status403Forbidden);
            return Results.Ok(SystemStatus.Read(storage.Root));
        });
    }

    private static async Task<bool> CanSeeMonitorAsync(ClaimsPrincipal me, UserManager<FalconUser> users)
    {
        var user = await users.GetUserAsync(me);
        if (user is null) return false;
        if (await users.IsInRoleAsync(user, FalconRoles.Admin)) return true;
        return (await users.GetClaimsAsync(user))
            .Any(c => c.Type == FalconClaims.Permission && c.Value == FalconPermissions.DashboardMonitor);
    }
}
