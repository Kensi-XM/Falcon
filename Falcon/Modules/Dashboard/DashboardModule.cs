using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;

namespace Falcon.Modules.Dashboard;

/// <summary>
/// Main panel: RESOURCE_MONITOR, QUICK_ACTIONS, KERNEL_LOG.
/// Available to every logged-in user.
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
        api.MapGet("/status", (FileStorage storage) => SystemStatus.Read(storage.Root));
    }
}
