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
    public DbSet<FileEntry> Files => Set<FileEntry>();
    public DbSet<ChatMessageEntity> ChatMessages => Set<ChatMessageEntity>();

    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);

        builder.Entity<FalconUser>(u =>
        {
            u.Property(x => x.DisplayName).HasMaxLength(64);
            u.Property(x => x.Theme).HasMaxLength(32);
            u.Property(x => x.Language).HasMaxLength(8);
        });

        builder.Entity<FileEntry>(f =>
        {
            f.Property(x => x.FileName).HasMaxLength(255);
            f.Property(x => x.ContentType).HasMaxLength(128);
            f.Property(x => x.OwnerName).HasMaxLength(256);
            f.Property(x => x.CreatedUtc).HasConversion(UtcConverter);
            f.HasIndex(x => new { x.Scope, x.OwnerId });
            f.HasOne(x => x.ChatMessage)
                .WithMany(m => m.Attachments)
                .HasForeignKey(x => x.ChatMessageId)
                .OnDelete(DeleteBehavior.SetNull);
        });

        builder.Entity<ChatMessageEntity>(m =>
        {
            m.Property(x => x.UserName).HasMaxLength(256);
            m.Property(x => x.Text).HasMaxLength(1000);
            m.Property(x => x.TimeUtc).HasConversion(UtcConverter);
        });
    }

    // SQLite has no time zones: values come back as "Unspecified". Mark them as UTC so
    // JSON gets a trailing "Z" and browsers convert the time to local correctly.
    private static readonly Microsoft.EntityFrameworkCore.Storage.ValueConversion.ValueConverter<DateTime, DateTime> UtcConverter =
        new(v => v, v => DateTime.SpecifyKind(v, DateTimeKind.Utc));
}
