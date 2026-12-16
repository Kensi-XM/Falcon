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
    public DbSet<ChatRoom> ChatRooms => Set<ChatRoom>();
    public DbSet<ChatRoomMember> ChatRoomMembers => Set<ChatRoomMember>();
    public DbSet<PushSubscription> PushSubscriptions => Set<PushSubscription>();

    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);

        builder.Entity<FalconUser>(u =>
        {
            u.Property(x => x.DisplayName).HasMaxLength(64);
            u.Property(x => x.Theme).HasMaxLength(32);
            u.Property(x => x.Language).HasMaxLength(8);
            u.Property(x => x.NickColor).HasMaxLength(16);
            u.Property(x => x.TimeZone).HasMaxLength(64);
            u.Property(x => x.PresenceMode).HasMaxLength(16);
            // SQLite keeps no time zone: read back as UTC, so browsers get "...Z" and do not
            // take it for local time ("last seen 3 h ago" right after leaving).
            u.Property(x => x.PresenceUntilUtc).HasConversion(UtcNullableConverter);
            u.Property(x => x.LastSeenUtc).HasConversion(UtcNullableConverter);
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
            m.Property(x => x.RoomId).HasDefaultValue(ChatRoom.Main); // existing messages -> main chat
            m.HasOne<ChatRoom>().WithMany().HasForeignKey(x => x.RoomId).OnDelete(DeleteBehavior.Restrict);
            m.HasIndex(x => new { x.RoomId, x.Id });
            m.HasIndex(x => x.TimeUtc);
            m.Property(x => x.EditedUtc).HasConversion(UtcNullableConverter);
            m.HasOne(x => x.ReplyTo).WithMany().HasForeignKey(x => x.ReplyToId).OnDelete(DeleteBehavior.SetNull);
        });

        builder.Entity<ChatRoom>(r =>
        {
            r.Property(x => x.Id).ValueGeneratedNever();
            r.Property(x => x.Name).HasMaxLength(32);
            r.HasOne<FalconUser>().WithMany().HasForeignKey(x => x.OwnerId).OnDelete(DeleteBehavior.SetNull);
            r.HasData(
                new ChatRoom { Id = ChatRoom.Main, Name = "main", Open = true },
                new ChatRoom { Id = ChatRoom.Private, Name = "private", Open = true, KeepCount = 50, KeepMinutes = 24 * 60 });
        });

        builder.Entity<ChatRoomMember>(m =>
        {
            m.HasKey(x => new { x.RoomId, x.UserId });
            m.HasIndex(x => x.UserId);
            m.Property(x => x.AddedUtc).HasConversion(UtcConverter);
            m.HasOne<ChatRoom>().WithMany().HasForeignKey(x => x.RoomId).OnDelete(DeleteBehavior.Cascade);
            m.HasOne<FalconUser>().WithMany().HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Cascade);
        });

        builder.Entity<PushSubscription>(p =>
        {
            p.Property(x => x.Endpoint).HasMaxLength(2048);
            p.Property(x => x.P256dh).HasMaxLength(128);
            p.Property(x => x.Auth).HasMaxLength(64);
            p.Property(x => x.Prefs).HasMaxLength(4096);
            p.HasIndex(x => x.Endpoint).IsUnique();
            p.HasIndex(x => x.UserId);
            p.Property(x => x.CreatedUtc).HasConversion(UtcConverter);
            p.Property(x => x.LastSentUtc).HasConversion(UtcNullableConverter);
            p.HasOne<FalconUser>().WithMany().HasForeignKey(x => x.UserId).OnDelete(DeleteBehavior.Cascade);
        });
    }

    // SQLite has no time zones: values come back as "Unspecified". Mark them as UTC so
    // JSON gets a trailing "Z" and browsers convert the time to local correctly.
    private static readonly Microsoft.EntityFrameworkCore.Storage.ValueConversion.ValueConverter<DateTime, DateTime> UtcConverter =
        new(v => v, v => DateTime.SpecifyKind(v, DateTimeKind.Utc));

    private static readonly Microsoft.EntityFrameworkCore.Storage.ValueConversion.ValueConverter<DateTime?, DateTime?> UtcNullableConverter =
        new(v => v, v => v.HasValue ? DateTime.SpecifyKind(v.Value, DateTimeKind.Utc) : v);
}
