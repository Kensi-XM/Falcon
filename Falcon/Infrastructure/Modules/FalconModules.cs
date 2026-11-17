using System.Security.Claims;
using Microsoft.AspNetCore.Authorization;
using Falcon.Infrastructure.Auth;
using Falcon.Modules.Admin;
using Falcon.Modules.Air;
using Falcon.Modules.Chat;
using Falcon.Modules.Dashboard;
using Falcon.Modules.Files;
using Falcon.Modules.Music;
using Falcon.Modules.Wled;

namespace Falcon.Infrastructure.Modules;

/// <summary>Registry of all modules plus the methods that wire them up in Program.cs.</summary>
public static class FalconModules
{
    /// <summary>The order of this list is the order of the menu items.</summary>
    public static readonly IReadOnlyList<IFalconModule> All =
    [
        new DashboardModule(),
        new WledModule(),
        new AirModule(),
        new ChatModule(),
        new MusicModule(),
        new FilesModule(),
        new AdminModule(),
    ];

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
        foreach (var module in All)
        {
            var policy = PolicyFor(module);
            var api = app.MapGroup($"/api/{module.Id}").RequireAuthorization(policy);
            module.MapEndpoints(api);
            module.MapHubs(app, policy);
        }
    }
}
