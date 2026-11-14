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
}
