using System.Security.Claims;
using System.Threading.RateLimiting;
using Falcon.Data;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Chat;

/// <param name="Audio">Music tags (title, artist, cover...) of an audio file, see AudioTags.</param>
public record AttachmentDto(Guid Id, string Name, long Size, string ContentType, string Kind, AudioInfo? Audio)
{
    public static AttachmentDto From(FileEntry f) =>
        new(f.Id, f.FileName, f.Size, f.ContentType, FileStorage.KindOf(f.ContentType), AudioTags.Parse(f.MediaInfo));
}

/// <summary>A short preview of the message being answered (shown above the reply).</summary>
public record ChatReplyDto(long Id, string User, string Text, int Files)
{
    public const int PreviewLength = 200;

    public static ChatReplyDto? From(ChatMessageEntity? m) => m is null ? null : new(
        m.Id, m.UserName,
        m.Text.Length > PreviewLength ? m.Text[..PreviewLength] : m.Text,
        m.Attachments.Count);
}

/// <param name="ByAdmin">Written by an admin: only admins may delete it.</param>
public record ChatMessageDto(long Id, int Room, string User, string Text, DateTime Time, DateTime? Edited,
    ChatReplyDto? Reply, bool ByAdmin, AttachmentDto[] Attachments)
{
    public static ChatMessageDto From(ChatMessageEntity m, ISet<string> adminIds) => new(
        m.Id, m.RoomId, m.UserName, m.Text, m.TimeUtc, m.EditedUtc,
        ChatReplyDto.From(m.ReplyTo), adminIds.Contains(m.UserId),
        m.Attachments.OrderBy(a => a.FileName).Select(AttachmentDto.From).ToArray());
}

public static class ChatQueries
{
    /// <summary>Ids of all admins (one small query; admins are a handful of users).</summary>
    public static async Task<HashSet<string>> AdminIdsAsync(FalconDbContext db) =>
        (await (from ur in db.UserRoles
                join r in db.Roles on ur.RoleId equals r.Id
                where r.Name == FalconRoles.Admin
                select ur.UserId).ToListAsync()).ToHashSet();

    /// <summary>
    /// Everyone with access to the chat (admins + the CHAT checkbox), for @mentions and name
    /// colours. Comes with /history - one request less on Tor.
    /// </summary>
    public static async Task<ChatPersonDto[]> PeopleAsync(FalconDbContext db)
    {
        var admins = await AdminIdsAsync(db);
        var granted = await db.UserClaims
            .Where(c => c.ClaimType == FalconClaims.Module && c.ClaimValue == "chat")
            .Select(c => c.UserId)
            .ToListAsync();
        var ids = admins.Concat(granted).ToHashSet();
        return (await db.Users.Where(u => ids.Contains(u.Id)).OrderBy(u => u.UserName).ToListAsync())
            .Select(u => new ChatPersonDto(u.UserName!, u.DisplayName, u.NickColor))
            .ToArray();
    }

    /// <summary>A message with everything its DTO needs.</summary>
    // AsSplitQuery: two collections (attachments of the message and of the quoted one) in one
    // JOIN would multiply rows; separate queries are faster and EF stops warning about it.
    public static IQueryable<ChatMessageEntity> WithDetails(this IQueryable<ChatMessageEntity> q) => q
        .AsSplitQuery()
        .Include(m => m.Attachments)
        .Include(m => m.ReplyTo).ThenInclude(r => r!.Attachments);
}

/// <summary>A page of older messages; More = there are even older ones.</summary>
public record ChatOlderDto(ChatMessageDto[] Messages, bool More);

/// <summary>A track of the MUSIC tab: the file plus where and by whom it was sent.</summary>
public record MusicTrackDto(AttachmentDto File, long Message, int Room, string User, DateTime Time);

public record ChatRoomDto(int Id, string Name, int? KeepCount, int? KeepMinutes)
{
    public static ChatRoomDto From(ChatRoom r) => new(r.Id, r.Name, r.KeepCount, r.KeepMinutes);
}

/// <summary>Someone who can use the chat: for @mentions and the colour of their name.</summary>
public record ChatPersonDto(string UserName, string? DisplayName, string? Color);

public record ChatHistoryDto(ChatRoomDto[] Rooms, ChatMessageDto[] Messages, ChatPersonDto[] People);

/// <summary>
/// Two-way SignalR hub. The browser calls Send(room, "text", [attachment ids]),
/// the server saves the message and broadcasts a "message" event to everyone connected.
/// The author comes from the auth cookie (Context.User), so the name cannot be spoofed.
/// Attachments are uploaded beforehand via /api/uploads (scope "chat").
///
/// Other events: "edited" (a changed message), "deleted" (message ids that are gone) and
/// "room" (changed auto-delete rules).
/// </summary>
[FalconHub("chat")]
public sealed class ChatHub(FalconDbContext db, FileStorage storage, UserManager<FalconUser> users) : Hub
{
    public const int MaxLength = 10000; // room for PGP messages; same as MAX_LENGTH in chat.js
    public const int MaxAttachments = 10;
    public const int MaxKeepCount = 10000;
    public const int MaxKeepMinutes = 366 * 24 * 60; // a year

    // Flood protection per user: a burst of 10 messages, then 1 per second.
    private static readonly PartitionedRateLimiter<string> SendLimiter =
        PartitionedRateLimiter.Create<string, string>(userId => RateLimitPartition.GetTokenBucketLimiter(userId,
            _ => new TokenBucketRateLimiterOptions
            {
                TokenLimit = 10,
                TokensPerPeriod = 1,
                ReplenishmentPeriod = TimeSpan.FromSeconds(1),
                QueueLimit = 0,
            }));

    private string Me => Context.User?.UserId() ?? throw new HubException("AccessDenied");

    private bool IsAdmin => Context.User?.IsInRole(FalconRoles.Admin) == true;

    /// <param name="replyTo">Id of the message this one answers (same room), or null.</param>
    public async Task Send(int room, string? text, Guid[]? attachments, long? replyTo)
    {
        using (var lease = SendLimiter.AttemptAcquire(Context.User?.UserId() ?? Context.ConnectionId))
        {
            if (!lease.IsAcquired)
                throw new HubException("TooManyMessages");
        }

        text = text?.Trim() ?? "";
        attachments = (attachments ?? []).Distinct().ToArray();

        // Error texts are codes that the client translates (err.* in i18n.js).
        if (text.Length > MaxLength || (text.Length == 0 && attachments.Length == 0))
            throw new HubException("MessageLength");
        if (attachments.Length > MaxAttachments)
            throw new HubException("TooManyAttachments");
        if (!await db.ChatRooms.AnyAsync(r => r.Id == room))
            throw new HubException("NotFound");

        var userId = Me;

        // Only the sender's own, finished, not-yet-sent chat uploads may be attached.
        var files = attachments.Length == 0
            ? []
            : await db.Files
                .Where(f => attachments.Contains(f.Id) && f.OwnerId == userId &&
                            f.Scope == FileScope.Chat && f.Status == FileStatus.Ready && f.ChatMessageId == null)
                .ToListAsync();
        if (files.Count != attachments.Length)
            throw new HubException("AttachmentInvalid");

        // The answered message must exist (it may have just been deleted) and be in the same room.
        var original = replyTo is null ? null : await db.ChatMessages
            .Include(m => m.Attachments)
            .FirstOrDefaultAsync(m => m.Id == replyTo && m.RoomId == room)
            ?? throw new HubException("ReplyGone");

        var message = new ChatMessageEntity
        {
            RoomId = room,
            UserId = userId,
            UserName = Context.User?.Identity?.Name ?? "unknown",
            Text = text,
            TimeUtc = DateTime.UtcNow,
            ReplyTo = original,
            Attachments = files,
        };
        db.ChatMessages.Add(message);
        await db.SaveChangesAsync();

        await Clients.All.SendAsync("message", ChatMessageDto.From(message, await ChatQueries.AdminIdsAsync(db)));

        // "Keep the last N": the new message may push the oldest one out.
        var gone = await ChatRetention.PurgeAsync(db, storage, room);
        if (gone.Length > 0) await Clients.All.SendAsync("deleted", gone);
    }

    /// <summary>Changes the text of one's own message (attachments stay as they are).</summary>
    public async Task Edit(long id, string? text)
    {
        text = text?.Trim() ?? "";
        var message = await db.ChatMessages.WithDetails().FirstOrDefaultAsync(m => m.Id == id)
            ?? throw new HubException("NotFound");
        if (message.UserId != Me)
            throw new HubException("AccessDenied");
        if (text.Length > MaxLength || (text.Length == 0 && message.Attachments.Count == 0))
            throw new HubException("MessageLength");
        if (text == message.Text) return;

        message.Text = text;
        message.EditedUtc = DateTime.UtcNow;
        await db.SaveChangesAsync();
        await Clients.All.SendAsync("edited", ChatMessageDto.From(message, await ChatQueries.AdminIdsAsync(db)));
    }

    /// <summary>
    /// Deletes a message (with its attachments).
    ///   - authors delete their own;
    ///   - admins delete any;
    ///   - users with the "chat.moderate" right delete any, except messages of admins.
    /// The right is read from the database, so taking it away works at once.
    /// </summary>
    public async Task Delete(long id)
    {
        var message = await db.ChatMessages.FirstOrDefaultAsync(m => m.Id == id)
            ?? throw new HubException("NotFound");
        if (message.UserId != Me && !IsAdmin)
        {
            var me = await users.FindByIdAsync(Me) ?? throw new HubException("AccessDenied");
            var canModerate = (await users.GetClaimsAsync(me))
                .Any(c => c.Type == FalconClaims.Permission && c.Value == FalconPermissions.ChatModerate);
            if (!canModerate || (await ChatQueries.AdminIdsAsync(db)).Contains(message.UserId))
                throw new HubException("AccessDenied");
        }

        await ChatRetention.DeleteAsync(db, storage, [message]);
        await Clients.All.SendAsync("deleted", new[] { id });
    }

    /// <summary>
    /// Auto-delete rules of a room; null switches a rule off. Any chat member may change them
    /// (everyone sees the change in the room header).
    /// </summary>
    public async Task SetRetention(int room, int? keepCount, int? keepMinutes)
    {
        if (keepCount is < 1 or > MaxKeepCount || keepMinutes is < 1 or > MaxKeepMinutes)
            throw new HubException("RetentionInvalid");
        var r = await db.ChatRooms.FindAsync(room) ?? throw new HubException("NotFound");

        r.KeepCount = keepCount;
        r.KeepMinutes = keepMinutes;
        await db.SaveChangesAsync();
        await Clients.All.SendAsync("room", ChatRoomDto.From(r));

        var gone = await ChatRetention.PurgeAsync(db, storage, room);
        if (gone.Length > 0) await Clients.All.SendAsync("deleted", gone);
    }
}

/// <summary>Removes messages (and their attachment files) by the rooms' auto-delete rules.</summary>
public static class ChatRetention
{
    /// <summary>Applies the rules of one room (or all) and returns the ids of deleted messages.</summary>
    public static async Task<long[]> PurgeAsync(FalconDbContext db, FileStorage storage, int? roomId = null,
        CancellationToken ct = default)
    {
        var rooms = await db.ChatRooms
            .Where(r => (roomId == null || r.Id == roomId) && (r.KeepCount != null || r.KeepMinutes != null))
            .ToListAsync(ct);
        var doomed = new List<ChatMessageEntity>();

        foreach (var r in rooms)
        {
            var query = db.ChatMessages.Where(m => m.RoomId == r.Id);
            if (r.KeepMinutes is int minutes)
            {
                var cutoff = DateTime.UtcNow.AddMinutes(-minutes);
                doomed.AddRange(await query.Where(m => m.TimeUtc < cutoff).ToListAsync(ct));
            }
            if (r.KeepCount is int count)
                doomed.AddRange(await query.OrderByDescending(m => m.Id).Skip(count).ToListAsync(ct));
        }

        doomed = doomed.DistinctBy(m => m.Id).ToList();
        if (doomed.Count > 0) await DeleteAsync(db, storage, doomed, ct);
        return doomed.Select(m => m.Id).ToArray();
    }

    public static async Task DeleteAsync(FalconDbContext db, FileStorage storage, List<ChatMessageEntity> messages,
        CancellationToken ct = default)
    {
        var ids = messages.Select(m => m.Id).ToList();
        var files = await db.Files.Where(f => f.ChatMessageId != null && ids.Contains(f.ChatMessageId.Value)).ToListAsync(ct);
        db.Files.RemoveRange(files);
        db.ChatMessages.RemoveRange(messages);
        await db.SaveChangesAsync(ct);
        foreach (var f in files) storage.DeleteData(f.Id);
    }
}

/// <summary>Every minute: deletes messages that got too old (the count rule runs on every send).</summary>
public sealed class ChatRetentionService(IServiceScopeFactory scopes, FileStorage storage,
    IHubContext<ChatHub> hub, ILogger<ChatRetentionService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            do
            {
                try
                {
                    using var scope = scopes.CreateScope();
                    var db = scope.ServiceProvider.GetRequiredService<FalconDbContext>();
                    var gone = await ChatRetention.PurgeAsync(db, storage, null, stoppingToken);
                    if (gone.Length > 0) await hub.Clients.All.SendAsync("deleted", gone, stoppingToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Chat auto-delete failed");
                }
            }
            while (await timer.WaitForNextTickAsync(stoppingToken));
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }
}

public sealed class ChatModule : IFalconModule
{
    public string Id => "chat";
    public string Title => "CHAT";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.AddHostedService<ChatRetentionService>();
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/chat/history - the rooms and the last 100 messages of each (one request: Tor is slow).
        api.MapGet("/history", async (FalconDbContext db) =>
        {
            var rooms = await db.ChatRooms.OrderBy(r => r.Id).ToListAsync();
            var messages = new List<ChatMessageEntity>();
            foreach (var r in rooms)
            {
                messages.AddRange(await db.ChatMessages
                    .Where(m => m.RoomId == r.Id)
                    .WithDetails()
                    .OrderByDescending(m => m.Id)
                    .Take(100)
                    .ToListAsync());
            }
            var admins = await ChatQueries.AdminIdsAsync(db);
            return new ChatHistoryDto(
                rooms.Select(ChatRoomDto.From).ToArray(),
                messages.OrderBy(m => m.Id).Select(m => ChatMessageDto.From(m, admins)).ToArray(),
                await ChatQueries.PeopleAsync(db));
        });

        // GET /api/chat/files/{id}/content[?download=true] - an attachment.
        // Visible to all chat users once sent; before that only to the uploader.
        api.MapGet("/files/{id:guid}/content", async (Guid id, bool? download, HttpContext http,
            ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
        {
            var entry = await db.Files.FindAsync(id);
            if (entry is null || entry.Scope != FileScope.Chat ||
                (entry.ChatMessageId is null && entry.OwnerId != me.UserId()))
                return Results.NotFound();
            return storage.Serve(http, entry, download == true);
        });

        // GET /api/chat/older?room=1&before=250 - the 100 messages of a room before that id
        // (scrolling up loads the history page by page; the first page comes with /history).
        api.MapGet("/older", async (int room, long before, FalconDbContext db) =>
        {
            const int page = 100;
            var older = await db.ChatMessages
                .Where(m => m.RoomId == room && m.Id < before)
                .WithDetails()
                .OrderByDescending(m => m.Id)
                .Take(page + 1) // one extra = "there is more"
                .ToListAsync();
            var admins = await ChatQueries.AdminIdsAsync(db);
            return new ChatOlderDto(
                older.Take(page).OrderBy(m => m.Id).Select(m => ChatMessageDto.From(m, admins)).ToArray(),
                older.Count > page);
        });

        // GET /api/chat/music - every music file sent to the chat, newest first (the MUSIC tab:
        // one playlist of everything, like the old VK). Voice messages are not music.
        api.MapGet("/music", async (FalconDbContext db) =>
        {
            var files = await db.Files
                .Where(f => f.Scope == FileScope.Chat && f.ChatMessageId != null && f.Status == FileStatus.Ready &&
                            f.ContentType.StartsWith("audio/") && !f.FileName.StartsWith("voice-"))
                .Include(f => f.ChatMessage)
                .OrderByDescending(f => f.ChatMessageId)
                .Take(1000)
                .ToListAsync();
            return files.Select(f => new MusicTrackDto(AttachmentDto.From(f), f.ChatMessage!.Id, f.ChatMessage.RoomId,
                f.ChatMessage.UserName, f.ChatMessage.TimeUtc));
        });

        // GET /api/chat/files/{id}/cover - the cover picture of a music file (same access rule).
        api.MapGet("/files/{id:guid}/cover", async (Guid id, HttpContext http,
            ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
        {
            var entry = await db.Files.FindAsync(id);
            if (entry is null || entry.Scope != FileScope.Chat ||
                (entry.ChatMessageId is null && entry.OwnerId != me.UserId()))
                return Results.NotFound();
            return storage.ServeCover(http, entry);
        });
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChatHub>("/hubs/chat").RequireAuthorization(policy);
    }
}
