using System.Security.Cryptography;
using Falcon.Data;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Infrastructure.Cli;

/// <summary>
/// Console commands of the Falcon program itself: the same settings and database as the
/// service, but no web server. On Linux they are run through the "falcon" helper, which starts
/// them as the service user (deploy/linux/falcon):
///
///   sudo falcon users                                   list accounts
///   sudo falcon passwd NAME [--random]                  new password (asked twice, or generated)
///   sudo falcon useradd NAME [--admin] [--modules a,b]  new account
///
/// They work while the service runs (SQLite allows that); a new password logs the account out
/// everywhere at once, like a reset in USERS.
/// </summary>
public static class FalconCli
{
    public sealed record Command(string Name, string[] Args);

    private static readonly string[] Names = ["users", "passwd", "useradd", "cli-help"];

    /// <summary>A console command, or null: start the server as usual.</summary>
    public static Command? Parse(string[] args) =>
        args.Length > 0 && Names.Contains(args[0]) ? new Command(args[0], args[1..]) : null;

    public static async Task<int> RunAsync(IServiceProvider services, Command command, string dataDir)
    {
        if (command.Name == "cli-help") { Help(); return 0; }

        // The database is made by the service on its first start (with migrations): the console
        // commands only use it, never create or upgrade it while the service may be running.
        if (!File.Exists(Path.Combine(dataDir, "falcon.db")))
        {
            Error($"no database in {dataDir} - start Falcon once first (sudo systemctl start falcon)");
            return 1;
        }

        using var scope = services.CreateScope();
        var sp = scope.ServiceProvider;
        var users = sp.GetRequiredService<UserManager<FalconUser>>();
        var db = sp.GetRequiredService<FalconDbContext>();
        try
        {
            return command.Name switch
            {
                "users" => await ListAsync(users),
                "passwd" => await PasswordAsync(users, db, command.Args),
                "useradd" => await AddAsync(users, command.Args),
                _ => 2,
            };
        }
        catch (InvalidOperationException ex)
        {
            Error(ex.Message);
            return 1;
        }
    }

    // ---------- commands ----------

    private static async Task<int> ListAsync(UserManager<FalconUser> users)
    {
        var all = await users.Users.OrderBy(u => u.UserName).ToListAsync();
        if (all.Count == 0) { Console.WriteLine("no accounts yet"); return 0; }
        Console.WriteLine($"{"NAME",-20} {"ROLE",-6} {"STATE",-7} SECTIONS");
        foreach (var u in all)
        {
            var admin = await users.IsInRoleAsync(u, FalconRoles.Admin);
            var claims = await users.GetClaimsAsync(u);
            var sections = admin ? "all" : string.Join(",", claims.Where(c => c.Type == FalconClaims.Module).Select(c => c.Value));
            var locked = u.LockoutEnd > DateTimeOffset.UtcNow ? "locked" : "ok";
            Console.WriteLine($"{u.UserName,-20} {(admin ? "admin" : "user"),-6} {locked,-7} {(sections.Length > 0 ? sections : "-")}");
        }
        return 0;
    }

    private static async Task<int> PasswordAsync(UserManager<FalconUser> users, FalconDbContext db, string[] args)
    {
        var name = args.FirstOrDefault(a => !a.StartsWith("--")) ?? throw new InvalidOperationException("usage: falcon passwd NAME [--random]");
        var user = await users.FindByNameAsync(name) ?? throw new InvalidOperationException($"no account '{name}' (see: falcon users)");

        var (password, generated) = ReadPassword(args.Contains("--random"));
        // Checked first, so the account is never left without a password.
        foreach (var validator in users.PasswordValidators)
            Check(await validator.ValidateAsync(users, user, password));

        Check(await users.RemovePasswordAsync(user));
        Check(await users.AddPasswordAsync(user, password));
        await users.SetLockoutEndDateAsync(user, null);
        await users.ResetAccessFailedCountAsync(user);
        // Every open session ends (the security stamp is checked every minute), and so do push
        // notifications to the devices that had this account - the same as a reset in USERS.
        await users.UpdateSecurityStampAsync(user);
        await db.PushSubscriptions.Where(s => s.UserId == user.Id).ExecuteDeleteAsync();

        Console.WriteLine($"password of '{user.UserName}' changed; it is logged out everywhere");
        if (generated) Console.WriteLine($"new password: {password}   (shown only now)");
        return 0;
    }

    private static async Task<int> AddAsync(UserManager<FalconUser> users, string[] args)
    {
        var name = args.FirstOrDefault(a => !a.StartsWith("--")) ??
                   throw new InvalidOperationException("usage: falcon useradd NAME [--admin] [--modules chat,files] [--random]");
        if (await users.FindByNameAsync(name) is not null) throw new InvalidOperationException($"'{name}' already exists");

        var isAdmin = args.Contains("--admin");
        var modulesArg = Option(args, "--modules");
        var grantable = FalconModules.Grantable.Select(m => m.Id).ToHashSet();
        var modules = (modulesArg ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        var unknown = modules.Where(m => !grantable.Contains(m)).ToList();
        if (unknown.Count > 0)
            throw new InvalidOperationException($"unknown section(s) {string.Join(", ", unknown)} - one of: {string.Join(", ", grantable)}");

        var (password, generated) = ReadPassword(args.Contains("--random"));
        var user = new FalconUser { UserName = name, DisplayName = name };
        Check(await users.CreateAsync(user, password));
        if (isAdmin) Check(await users.AddToRoleAsync(user, FalconRoles.Admin));
        foreach (var m in modules)
            Check(await users.AddClaimAsync(user, new System.Security.Claims.Claim(FalconClaims.Module, m)));

        Console.WriteLine($"account '{name}' created{(isAdmin ? " (administrator: every section)" : modules.Count > 0 ? $" with: {string.Join(", ", modules)}" : " (no sections yet: tick them in USERS)")}");
        if (generated) Console.WriteLine($"password: {password}   (shown only now)");
        return 0;
    }

    // ---------- helpers ----------

    private static string? Option(string[] args, string name)
    {
        var i = Array.IndexOf(args, name);
        if (i >= 0 && i + 1 < args.Length) return args[i + 1];
        return args.FirstOrDefault(a => a.StartsWith(name + "="))?[(name.Length + 1)..];
    }

    /// <summary>A password: generated, read from a pipe (scripts), or typed twice without echo.</summary>
    private static (string Password, bool Generated) ReadPassword(bool random)
    {
        if (random) return (RandomNumberGenerator.GetString("ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789", 20), true);
        if (Console.IsInputRedirected)
            return ((Console.ReadLine() ?? "").TrimEnd('\r', '\n'), false);
        while (true)
        {
            var first = ReadHidden("new password (at least 12 characters): ");
            if (first.Length < 12) { Console.WriteLine("  too short"); continue; }
            if (ReadHidden("once more: ") == first) return (first, false);
            Console.WriteLine("  the passwords differ");
        }
    }

    private static string ReadHidden(string prompt)
    {
        Console.Write(prompt);
        var text = new System.Text.StringBuilder();
        while (true)
        {
            var key = Console.ReadKey(intercept: true);
            if (key.Key == ConsoleKey.Enter) break;
            if (key.Key == ConsoleKey.Backspace) { if (text.Length > 0) text.Length--; continue; }
            if (!char.IsControl(key.KeyChar)) text.Append(key.KeyChar);
        }
        Console.WriteLine();
        return text.ToString();
    }

    private static void Check(IdentityResult result)
    {
        if (!result.Succeeded) throw new InvalidOperationException(string.Join("; ", result.Errors.Select(e => e.Description)));
    }

    private static void Error(string message) => Console.Error.WriteLine($"!! {message}");

    private static void Help() => Console.WriteLine("""
        Falcon console commands (on Linux through the "falcon" helper, as root):
          users                                   list accounts
          passwd NAME [--random]                  set a new password (asked twice, read from a pipe, or generated)
          useradd NAME [--admin] [--modules a,b] [--random]
                                                  new account; sections: chat, files, wled, air (music comes with chat)
        """);
}
