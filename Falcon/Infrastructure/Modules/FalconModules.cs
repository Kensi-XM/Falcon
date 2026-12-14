using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Falcon.Infrastructure.Auth;
using Falcon.Modules.Admin;
using Falcon.Modules.Air;
using Falcon.Modules.Charger;
using Falcon.Modules.Chat;
using Falcon.Modules.Dashboard;
using Falcon.Modules.Files;
using Falcon.Modules.Matrix;
using Falcon.Modules.Music;
using Falcon.Modules.Wled;

namespace Falcon.Infrastructure.Modules;

/// <summary>Registry of all modules plus the methods that wire them up in Program.cs.</summary>
public static class FalconModules
{
    /// <summary>Every module in the app. The order of this list is the order of the menu items.</summary>
    public static readonly IReadOnlyList<IFalconModule> Known =
    [
        new DashboardModule(),
        new WledModule(),
        new AirModule(),
        new ChargerModule(),
        new ChatModule(),
        new MusicModule(),
        new FilesModule(),
        new MatrixModule(),
        new AdminModule(),
    ];

    /// <summary>
    /// The modules switched on in this installation (see <see cref="Configure"/>). Everything
    /// else - menu, API, hubs, background jobs, the checkboxes in USERS - only sees these.
    /// </summary>
    public static IReadOnlyList<IFalconModule> All { get; private set; } = Known;

    /// <summary>The modules switched off in the settings.</summary>
    public static IEnumerable<IFalconModule> Disabled => Known.Except(All);

    public const string ConfigSection = "Falcon:Modules";

    /// <summary>
    /// Reads which modules are on: "Falcon": { "Modules": { "Wled": false } } in appsettings,
    /// Falcon__Modules__Wled=false as an environment variable, or --Falcon:Modules:Wled=false
    /// on the command line. A module that is not mentioned is on. A module sharing another's
    /// access (MUSIC uses CHAT) goes off together with it.
    /// </summary>
    public static void Configure(IConfiguration configuration)
    {
        var section = configuration.GetSection(ConfigSection);
        var on = Known.Where(m => !m.CanDisable || section.GetValue(m.Id, true)).ToList();
        on.RemoveAll(m => m.SameAccessAs is { } owner && !on.Any(o => o.Id == owner));
        All = on;
    }

    /// <summary>Modules whose access is granted via checkboxes (not those sharing another's).</summary>
    public static IEnumerable<IFalconModule> Grantable =>
        All.Where(m => m.Access == ModuleAccess.Granted && m.SameAccessAs is null);

    /// <summary>The module id whose checkbox (claim) decides the access.</summary>
    private static string AccessId(IFalconModule module) => module.SameAccessAs ?? module.Id;

    public static string PolicyFor(IFalconModule module) => module.Access switch
    {
        ModuleAccess.AnyUser => FalconPolicies.AnyUser,
        ModuleAccess.AdminOnly => FalconPolicies.Admin,
        _ => FalconPolicies.ForModule(AccessId(module)),
    };

    /// <summary>Same check as the policies; used to build the menu.</summary>
    public static bool CanAccess(ClaimsPrincipal user, IFalconModule module) => module.Access switch
    {
        ModuleAccess.AnyUser => true,
        ModuleAccess.AdminOnly => user.IsInRole(FalconRoles.Admin),
        _ => user.IsInRole(FalconRoles.Admin) || user.HasClaim(FalconClaims.Module, AccessId(module)),
    };

    /// <summary>Called in Program.cs before builder.Build().</summary>
    public static IServiceCollection AddFalconModules(this IServiceCollection services, IConfiguration configuration)
    {
        Configure(configuration);
        var auth = services.AddAuthorizationBuilder()
            // Any endpoint without its own rule needs a login: a new endpoint someone forgets to
            // protect is closed, not open to the internet. Public ones say AllowAnonymous()
            // (login, static files, the pages that send to /login.html themselves).
            .SetFallbackPolicy(new AuthorizationPolicyBuilder().RequireAuthenticatedUser().Build())
            .AddPolicy(FalconPolicies.AnyUser, p => p.RequireAuthenticatedUser())
            .AddPolicy(FalconPolicies.Admin, p => p.RequireRole(FalconRoles.Admin));

        foreach (var module in All)
        {
            module.AddServices(services, configuration);

            if (module.Access == ModuleAccess.Granted && module.SameAccessAs is null)
            {
                var id = module.Id;
                auth.AddPolicy(FalconPolicies.ForModule(id), p => p
                    .RequireAuthenticatedUser()
                    .RequireAssertion(ctx =>
                        ctx.User.IsInRole(FalconRoles.Admin) || ctx.User.HasClaim(FalconClaims.Module, id)));
            }
        }

        return services;
    }

    /// <summary>Called in Program.cs after builder.Build().</summary>
    public static void MapFalconModules(this WebApplication app)
    {
        app.Logger.LogInformation("Modules on: {On}; off: {Off}",
            string.Join(", ", All.Select(m => m.Id)),
            Disabled.Any() ? string.Join(", ", Disabled.Select(m => m.Id)) : "none");

        foreach (var module in All)
        {
            var policy = PolicyFor(module);
            var api = app.MapGroup($"/api/{module.Id}").RequireAuthorization(policy);
            module.MapEndpoints(api);
            module.MapHubs(app, policy);
        }
    }
}
