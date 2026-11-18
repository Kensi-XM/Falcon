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

    /// <summary>An extra right inside a section, e.g.  falcon:perm = chat.moderate  (see FalconPermissions).</summary>
    public const string Permission = "falcon:perm";
}

/// <summary>
/// Extra rights the admin can grant with checkboxes (USERS). Admins have all of them.
/// Checked against the database at the moment of use, so taking a right away works at once.
/// </summary>
public static class FalconPermissions
{
    /// <summary>Delete other people's chat messages (but never an admin's) and manage the members of closed rooms one belongs to.</summary>
    public const string ChatModerate = "chat.moderate";

    /// <summary>See RESOURCE_MONITOR on the dashboard (host, OS, CPU, memory, disk, uptime).</summary>
    public const string DashboardMonitor = "dashboard.monitor";

    public static readonly (string Id, string Title)[] All =
    [
        (ChatModerate, "CHAT: MODERATE"),
        (DashboardMonitor, "DASHBOARD: RESOURCE_MONITOR"),
    ];
}

/// <summary>Authorization policy names (checked by both the API and SignalR).</summary>
public static class FalconPolicies
{
    public const string AnyUser = "any-user";
    public const string Admin = "admin";

    public static string ForModule(string moduleId) => $"module:{moduleId}";
}
