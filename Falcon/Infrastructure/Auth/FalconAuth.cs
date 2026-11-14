namespace Falcon.Infrastructure.Auth;

/// <summary>Roles. Currently just one: the administrator, who can see everything.</summary>
public static class FalconRoles
{
    public const string Admin = "Admin";
}

/// <summary>
/// Claim type that marks access to a section.
/// A user with access to WLED has the claim  falcon:module = wled  in the database.
/// The checkboxes in the admin panel add/remove these claims.
/// </summary>
public static class FalconClaims
{
    public const string Module = "falcon:module";
}

/// <summary>Authorization policy names (checked by both the API and SignalR).</summary>
public static class FalconPolicies
{
    public const string AnyUser = "any-user";
    public const string Admin = "admin";

    public static string ForModule(string moduleId) => $"module:{moduleId}";
}
