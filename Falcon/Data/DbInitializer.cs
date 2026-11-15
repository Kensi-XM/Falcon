using Falcon.Infrastructure.Auth;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Data;

/// <summary>
/// Runs once at startup: applies database migrations and, if there are no users yet,
/// creates the first administrator from the Falcon:InitialAdmin settings.
/// </summary>
public static class DbInitializer
{
    public static async Task InitializeAsync(IServiceProvider services, IConfiguration config, ILogger logger)
    {
        using var scope = services.CreateScope();
        var sp = scope.ServiceProvider;

        var db = sp.GetRequiredService<FalconDbContext>();
        await ClearStaleMigrationLockAsync(db, logger);
        await db.Database.MigrateAsync();

        var roles = sp.GetRequiredService<RoleManager<IdentityRole>>();
        if (!await roles.RoleExistsAsync(FalconRoles.Admin))
            await roles.CreateAsync(new IdentityRole(FalconRoles.Admin));

        var users = sp.GetRequiredService<UserManager<FalconUser>>();
        if (await users.Users.AnyAsync())
            return;

        var userName = config["Falcon:InitialAdmin:UserName"];
        var password = config["Falcon:InitialAdmin:Password"];
        if (string.IsNullOrWhiteSpace(userName) || string.IsNullOrEmpty(password))
        {
            logger.LogWarning("No users in the database and Falcon:InitialAdmin is not set - nobody can log in.");
            return;
        }

        var admin = new FalconUser { UserName = userName, DisplayName = userName };
        var result = await users.CreateAsync(admin, password);
        if (!result.Succeeded)
        {
            logger.LogError("Failed to create the administrator: {Errors}",
                string.Join("; ", result.Errors.Select(e => e.Description)));
            return;
        }

        await users.AddToRoleAsync(admin, FalconRoles.Admin);
        logger.LogInformation("Administrator '{User}' created. The password can now be removed from settings.", userName);
    }

    /// <summary>
    /// EF Core puts a lock row into "__EFMigrationsLock" while migrating. If the process is
    /// killed in the middle (e.g. by a service start timeout), the row stays and every later
    /// start waits for it forever. Only one Falcon process runs at a time (systemd), so a
    /// lock found at startup is always stale and can be removed.
    /// </summary>
    private static async Task ClearStaleMigrationLockAsync(FalconDbContext db, ILogger logger)
    {
        // A new database has no lock table yet - check first instead of logging a failed DELETE.
        var connection = db.Database.GetDbConnection();
        await connection.OpenAsync();
        try
        {
            await using var check = connection.CreateCommand();
            check.CommandText = "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = '__EFMigrationsLock'";
            if (Convert.ToInt64(await check.ExecuteScalarAsync()) == 0) return;

            await using var delete = connection.CreateCommand();
            delete.CommandText = "DELETE FROM \"__EFMigrationsLock\"";
            if (await delete.ExecuteNonQueryAsync() > 0)
                logger.LogWarning("Removed a stale database migration lock left by an interrupted start.");
        }
        finally
        {
            await connection.CloseAsync();
        }
    }
}
