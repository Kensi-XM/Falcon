namespace Falcon.Infrastructure.Modules;

/// <summary>Who may open a section.</summary>
public enum ModuleAccess
{
    /// <summary>Any logged-in user (e.g. the main dashboard).</summary>
    AnyUser,
    /// <summary>Only users the admin has granted access to (checkbox).</summary>
    Granted,
    /// <summary>Administrators only.</summary>
    AdminOnly,
}

/// <summary>
/// Contract for a Falcon module (section). To add a new feature:
///   1. create a Modules/YourModule folder and a class implementing this interface;
///   2. add it to the FalconModules.Known list;
///   3. create wwwroot/js/panels/{Id}.js with the panel UI.
/// Everything else (the /api/{Id} prefix, permission checks, the menu item, switching it off
/// with Falcon:Modules:{Id}=false) is wired automatically. Step by step: docs/en/modules.md.
/// </summary>
public interface IFalconModule
{
    /// <summary>Short latin id: part of the URL (/api/wled) and the access claim value.</summary>
    string Id { get; }

    /// <summary>Terminal-style menu title, e.g. LED_CONTROL.</summary>
    string Title { get; }

    ModuleAccess Access { get; }

    /// <summary>
    /// Id of another module whose access this one shares (no checkbox of its own), e.g. MUSIC
    /// is open to everyone who has CHAT. Null = its own access.
    /// </summary>
    string? SameAccessAs => null;

    /// <summary>
    /// Can be switched off in the settings (Falcon:Modules:{Id} = false). Only the parts the app
    /// cannot work without (DASHBOARD, USERS) say false.
    /// </summary>
    bool CanDisable => true;

    /// <summary>Registers the module's services (HTTP clients, background jobs, options).</summary>
    void AddServices(IServiceCollection services, IConfiguration configuration) { }

    /// <summary>
    /// The module's API. The group already has the /api/{Id} prefix and requires the right
    /// permission, so inside you just write api.MapGet("/state", ...).
    /// </summary>
    void MapEndpoints(RouteGroupBuilder api);

    /// <summary>The module's SignalR hubs. <paramref name="policy"/> is the module's access policy.</summary>
    void MapHubs(IEndpointRouteBuilder app, string policy) { }
}
