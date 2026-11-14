using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Data;

/// <summary>
/// Application database (a single SQLite file). IdentityDbContext already contains the
/// users, roles and claims tables. New module tables (e.g. chat history) are added here
/// as DbSet&lt;T&gt; properties, followed by a new migration:
///   dotnet ef migrations add MigrationName -o Data/Migrations
/// </summary>
public class FalconDbContext(DbContextOptions<FalconDbContext> options)
    : IdentityDbContext<FalconUser>(options)
{
    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);

        builder.Entity<FalconUser>(u =>
        {
            u.Property(x => x.DisplayName).HasMaxLength(64);
            u.Property(x => x.Theme).HasMaxLength(32);
            u.Property(x => x.Language).HasMaxLength(8);
        });
    }
}
