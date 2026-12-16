using System.Collections.Concurrent;
using System.Security.Claims;
using System.Text.Json;
using System.Threading.RateLimiting;
using Falcon.Data;
using Falcon.Infrastructure;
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

/// <summary>
/// Who sees which room. Open rooms (1, 2) are for every chat user; closed rooms only for their
/// members. Everything that shows a room's messages, files or music goes through these.
/// </summary>
public static class ChatAccess
{
    public static IQueryable<ChatRoom> VisibleRooms(this FalconDbContext db, string userId) =>
        db.ChatRooms.Where(r => r.Open || db.ChatRoomMembers.Any(m => m.RoomId == r.Id && m.UserId == userId));

    public static Task<bool> CanSeeRoomAsync(this FalconDbContext db, string userId, int room) =>
        db.VisibleRooms(userId).AnyAsync(r => r.Id == room);

    public static async Task<HashSet<int>> RoomIdsAsync(this FalconDbContext db, string userId,
        CancellationToken ct = default) =>
        (await db.VisibleRooms(userId).Select(r => r.Id).ToListAsync(ct)).ToHashSet();

    /// <summary>
    /// A chat attachment the user may download: a sent one from a room they see, or their own
    /// upload that has not been sent yet. Null = 404 (no hint that the file exists).
    /// </summary>
    public static async Task<FileEntry?> VisibleFileAsync(this FalconDbContext db, Guid id, string? userId)
    {
        if (userId is null) return null;
        var entry = await db.Files.Include(f => f.ChatMessage).FirstOrDefaultAsync(f => f.Id == id);
        if (entry is null || entry.Scope != FileScope.Chat) return null;
        if (entry.ChatMessage is null) return entry.OwnerId == userId ? entry : null;
        return await db.CanSeeRoomAsync(userId, entry.ChatMessage.RoomId) ? entry : null;
    }
}

public static class ChatQueries
{
    /// <summary>Ids of all admins (one small query; admins are a handful of users).</summary>
    public static async Task<HashSet<string>> AdminIdsAsync(FalconDbContext db) =>
        (await (from ur in db.UserRoles
                join r in db.Roles on ur.RoleId equals r.Id
                where r.Name == FalconRoles.Admin
                select ur.UserId).ToListAsync()).ToHashSet();

    /// <summary>Ids of everyone with access to the chat (admins + the CHAT checkbox).</summary>
    public static async Task<HashSet<string>> ChatUserIdsAsync(FalconDbContext db)
    {
        var admins = await AdminIdsAsync(db);
        var granted = await db.UserClaims
            .Where(c => c.ClaimType == FalconClaims.Module && c.ClaimValue == "chat")
            .Select(c => c.UserId)
            .ToListAsync();
        return admins.Concat(granted).ToHashSet();
    }

    /// <summary>
    /// Everyone with access to the chat, for @mentions, name colours and inviting to rooms.
    /// Comes with /history - one request less on Tor.
    /// </summary>
    public static async Task<ChatPersonDto[]> PeopleAsync(FalconDbContext db)
    {
        var ids = await ChatUserIdsAsync(db);
        return (await db.Users.Where(u => ids.Contains(u.Id)).OrderBy(u => u.UserName).ToListAsync())
            .Select(u => new ChatPersonDto(u.UserName!, u.DisplayName, u.NickColor))
            .ToArray();
    }

    /// <summary>Rooms as the client sees them: closed ones with their owner and members.</summary>
    public static async Task<ChatRoomDto[]> RoomDtosAsync(FalconDbContext db, IReadOnlyCollection<ChatRoom> rooms)
    {
        var closed = rooms.Where(r => !r.Open).Select(r => r.Id).ToList();
        var members = closed.Count == 0 ? [] : await (
            from m in db.ChatRoomMembers
            join u in db.Users on m.UserId equals u.Id
            where closed.Contains(m.RoomId)
            orderby m.AddedUtc, u.UserName
            select new { m.RoomId, u.UserName }).ToListAsync();
        var ownerIds = rooms.Where(r => r.OwnerId != null).Select(r => r.OwnerId!).Distinct().ToList();
        var owners = ownerIds.Count == 0 ? [] : await db.Users
            .Where(u => ownerIds.Contains(u.Id))
            .ToDictionaryAsync(u => u.Id, u => u.UserName!);
        return rooms.Select(r => new ChatRoomDto(r.Id, r.Name, r.KeepCount, r.KeepMinutes, r.Open,
                r.OwnerId is null ? null : owners.GetValueOrDefault(r.OwnerId),
                members.Where(m => m.RoomId == r.Id).Select(m => m.UserName!).ToArray()))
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

/// <summary>A day with messages (the calendar): "yyyy-MM-dd" in the user's time zone.</summary>
public record ChatDayDto(string Day, int Count);

/// <summary>Messages per quarter of an hour (quarters since 1970), as counted by the database.</summary>
public sealed class ChatQuarter
{
    public long Quarter { get; set; }
    public int Count { get; set; }
}

/// <summary>A track of the MUSIC tab: the file plus where and by whom it was sent.</summary>
public record MusicTrackDto(AttachmentDto File, long Message, int Room, string User, DateTime Time);

/// <param name="Open">Open to every chat user (no member list).</param>
/// <param name="Owner">User name of the creator of a closed room (null when gone).</param>
/// <param name="Members">User names of the members of a closed room; empty for open rooms.</param>
public record ChatRoomDto(int Id, string Name, int? KeepCount, int? KeepMinutes, bool Open, string? Owner,
    string[] Members);

/// <summary>Someone who can use the chat: for @mentions and the colour of their name.</summary>
public record ChatPersonDto(string UserName, string? DisplayName, string? Color);

public record ChatHistoryDto(ChatRoomDto[] Rooms, ChatMessageDto[] Messages, ChatPersonDto[] People,
    ChatPresenceDto[] Presence);

/// <summary>Messages deleted in one room (sent as "deleted" to that room's members only).</summary>
public record ChatGone(int Room, long[] Ids);

/// <summary>
/// SignalR groups per room: every chat connection is in the group of each room it may see, and
/// room events go to that group only, so a closed room's messages never reach non-members.
/// The groups of a connection are tracked here (SignalR cannot list them); they are set when
/// the connection opens, re-set at once when a user's rooms change, and re-checked against the
/// database every minute (ChatRetentionService), the way HubAccessWatchdog re-checks access.
/// </summary>
public sealed class ChatGroups(IHubContext<ChatHub> hub)
{
    private sealed class Connection(string userId)
    {
        public string UserId { get; } = userId;
        public HashSet<int> Rooms { get; set; } = [];
        // One update at a time: two overlapping ones (connect + a membership change) could
        // otherwise run their add/remove calls out of order and leave the connection in a
        // room's group while Rooms says it is not - and the minute re-check would never see it.
        public SemaphoreSlim Gate { get; } = new(1, 1);
    }

    private readonly ConcurrentDictionary<string, Connection> _connections = new();

    public static string Name(int room) => $"room:{room}";

    public void Connected(string connectionId, string userId) => _connections[connectionId] = new Connection(userId);

    public void Disconnected(string connectionId) => _connections.TryRemove(connectionId, out _);

    /// <summary>Puts one connection into exactly these rooms' groups.</summary>
    public async Task ApplyAsync(string connectionId, ISet<int> rooms)
    {
        if (!_connections.TryGetValue(connectionId, out var c)) return;
        await c.Gate.WaitAsync();
        try
        {
            var add = rooms.Except(c.Rooms).ToArray();
            var remove = c.Rooms.Except(rooms).ToArray();
            c.Rooms = [.. rooms];
            foreach (var r in remove) await hub.Groups.RemoveFromGroupAsync(connectionId, Name(r));
            foreach (var r in add) await hub.Groups.AddToGroupAsync(connectionId, Name(r));
        }
        finally
        {
            c.Gate.Release();
        }
    }

    /// <summary>The user's rooms changed: re-reads them and updates all their open connections.</summary>
    public async Task SyncUserAsync(FalconDbContext db, string userId, CancellationToken ct = default)
    {
        var ids = _connections.Where(kv => kv.Value.UserId == userId).Select(kv => kv.Key).ToArray();
        if (ids.Length == 0) return;
        var rooms = await db.RoomIdsAsync(userId, ct);
        foreach (var id in ids) await ApplyAsync(id, rooms);
    }

    public async Task SyncAllAsync(FalconDbContext db, CancellationToken ct = default)
    {
        foreach (var userId in _connections.Values.Select(c => c.UserId).Distinct().ToArray())
            await SyncUserAsync(db, userId, ct);
    }
}

public static class ChatHubClients
{
    public static async Task SendDeletedAsync(this IHubClients<IClientProxy> clients, IEnumerable<ChatGone> gone,
        CancellationToken ct = default)
    {
        foreach (var g in gone)
            await clients.Group(ChatGroups.Name(g.Room)).SendAsync("deleted", g.Ids, ct);
    }
}

/// <summary>
/// Two-way SignalR hub. The browser calls Send(room, "text", [attachment ids]),
/// the server saves the message and broadcasts a "message" event to the room's group.
/// The author comes from the auth cookie (Context.User), so the name cannot be spoofed.
/// Attachments are uploaded beforehand via /api/uploads (scope "chat").
///
/// Other events (all to the room's members only): "edited" (a changed message), "deleted"
/// (message ids that are gone), "room" (a room appeared or changed: rules, name, members) and
/// "roomGone" (room id: deleted, or the user left / was removed).
/// </summary>
[FalconHub("chat")]
public sealed class ChatHub(FalconDbContext db, FileStorage storage, UserManager<FalconUser> users,
    ChatGroups groups, ChatPresence presence, ChatPush push) : Hub
{
    public const int MaxLength = 10000; // room for PGP messages; same as MAX_LENGTH in chat.js
    public const int MaxAttachments = 10;
    public const int MaxKeepCount = 10000;
    public const int MaxKeepMinutes = 366 * 24 * 60; // a year
    public const int MaxOwnedRooms = 50;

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

    /// <summary>
    /// Flood protection (shared by sending, editing and room changes - each one is broadcast).
    /// The lease is released at once: a token bucket refills by time, not by release.
    /// </summary>
    private void Throttle()
    {
        using var lease = SendLimiter.AttemptAcquire(Context.User?.UserId() ?? Context.ConnectionId);
        if (!lease.IsAcquired)
            throw new HubException("TooManyMessages");
    }

    private IClientProxy Room(int room) => Clients.Group(ChatGroups.Name(room));

    public override async Task OnConnectedAsync()
    {
        // Registered before the rooms are read: a membership change in between re-syncs it.
        groups.Connected(Context.ConnectionId, Me);
        await groups.ApplyAsync(Context.ConnectionId, await db.RoomIdsAsync(Me));
        await presence.ConnectedAsync(db, Context.ConnectionId, Me);
        await base.OnConnectedAsync();
    }

    public override async Task OnDisconnectedAsync(Exception? exception)
    {
        groups.Disconnected(Context.ConnectionId);
        if (Context.User?.UserId() is { } userId)
            await presence.DisconnectedAsync(Context.ConnectionId, userId);
        await base.OnDisconnectedAsync(exception);
    }

    // ---------- presence (ChatPresence) ----------

    /// <summary>This tab is in use (visible, touched lately) or not. Sent by chat-session.js on changes.</summary>
    public Task Activity(bool inUse)
    {
        // Each change may be broadcast to everyone: a tab flipping it very often is just ignored
        // for a while (its next report brings the state up to date).
        using var lease = ActivityLimiter.AttemptAcquire(Context.ConnectionId);
        return lease.IsAcquired ? presence.ActivityAsync(Context.ConnectionId, Me, inUse) : Task.CompletedTask;
    }

    private static readonly PartitionedRateLimiter<string> ActivityLimiter =
        PartitionedRateLimiter.Create<string, string>(id => RateLimitPartition.GetTokenBucketLimiter(id,
            _ => new TokenBucketRateLimiterOptions
            {
                TokenLimit = 20,
                TokensPerPeriod = 1,
                ReplenishmentPeriod = TimeSpan.FromSeconds(3),
                QueueLimit = 0,
            }));

    /// <summary>
    /// Status by hand: "auto" (detected), "online" (needs minutes: then back to auto), "away",
    /// "busy", "invisible" (minutes optional). Errors: PresenceInvalid.
    /// </summary>
    public async Task SetPresence(string? mode, int? minutes)
    {
        Throttle();
        if (mode is null || !ChatPresence.Modes.Contains(mode) || minutes is < 1 or > ChatPresence.MaxMinutes ||
            (mode == "online" && minutes is null))
            throw new HubException("PresenceInvalid");
        await presence.SetModeAsync(db, Me, mode, minutes);
    }

    /// <param name="replyTo">Id of the message this one answers (same room), or null.</param>
    public async Task Send(int room, string? text, Guid[]? attachments, long? replyTo)
    {
        Throttle();

        text = text?.Trim() ?? "";
        attachments = (attachments ?? []).Distinct().ToArray();

        // Error texts are codes that the client translates (err.* in i18n.js).
        if (text.Length > MaxLength || (text.Length == 0 && attachments.Length == 0))
            throw new HubException("MessageLength");
        if (attachments.Length > MaxAttachments)
            throw new HubException("TooManyAttachments");

        var userId = Me;
        if (!await db.CanSeeRoomAsync(userId, room))
            throw new HubException("NotFound");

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

        await Room(room).SendAsync("message", ChatMessageDto.From(message, await ChatQueries.AdminIdsAsync(db)));
        await push.MessageAsync(db, message); // devices of people not using Falcon right now (ChatPush.cs)

        // "Keep the last N": the new message may push the oldest one out.
        await Clients.SendDeletedAsync(await ChatRetention.PurgeAsync(db, storage, room));
    }

    /// <summary>A message in a room the caller sees (others look like they do not exist).</summary>
    private async Task<ChatMessageEntity> VisibleMessageAsync(long id, bool details)
    {
        var query = details ? db.ChatMessages.WithDetails() : db.ChatMessages;
        var message = await query.FirstOrDefaultAsync(m => m.Id == id) ?? throw new HubException("NotFound");
        if (!await db.CanSeeRoomAsync(Me, message.RoomId))
            throw new HubException("NotFound");
        return message;
    }

    /// <summary>Changes the text of one's own message (attachments stay as they are).</summary>
    public async Task Edit(long id, string? text)
    {
        Throttle();
        text = text?.Trim() ?? "";
        var message = await VisibleMessageAsync(id, details: true);
        if (message.UserId != Me)
            throw new HubException("AccessDenied");
        if (text.Length > MaxLength || (text.Length == 0 && message.Attachments.Count == 0))
            throw new HubException("MessageLength");
        if (text == message.Text) return;

        message.Text = text;
        message.EditedUtc = DateTime.UtcNow;
        await db.SaveChangesAsync();
        await Room(message.RoomId).SendAsync("edited", ChatMessageDto.From(message, await ChatQueries.AdminIdsAsync(db)));
    }

    /// <summary>
    /// Admin role, read from the database: the connection's cookie may be hours old, and an
    /// admin who was demoted meanwhile must not keep admin rights in an open chat tab.
    /// </summary>
    private async Task<bool> IsAdminAsync() =>
        (await ChatQueries.AdminIdsAsync(db)).Contains(Me);

    /// <summary>
    /// The "chat.moderate" right (admins have it too). Read from the database, so taking it
    /// away works at once.
    /// </summary>
    private async Task<bool> CanModerateAsync()
    {
        if (await IsAdminAsync()) return true;
        var me = await users.FindByIdAsync(Me);
        return me is not null && (await users.GetClaimsAsync(me))
            .Any(c => c.Type == FalconClaims.Permission && c.Value == FalconPermissions.ChatModerate);
    }

    /// <summary>
    /// Deletes a message (with its attachments), in rooms the caller sees:
    ///   - authors delete their own;
    ///   - admins delete any;
    ///   - users with the "chat.moderate" right delete any, except messages of admins.
    /// </summary>
    public async Task Delete(long id)
    {
        var message = await VisibleMessageAsync(id, details: false);
        if (message.UserId != Me)
        {
            var admins = await ChatQueries.AdminIdsAsync(db);
            var allowed = admins.Contains(Me) || (await CanModerateAsync() && !admins.Contains(message.UserId));
            if (!allowed) throw new HubException("AccessDenied");
        }

        await ChatRetention.DeleteAsync(db, storage, [message]);
        await Room(message.RoomId).SendAsync("deleted", new[] { id });
    }

    /// <summary>
    /// Auto-delete rules of a room; null switches a rule off. A rule deletes history at once
    /// and for good ("keep the last 1" empties the room), so not everyone may change them:
    /// open rooms - admins and moderators; closed rooms - also their owner.
    /// </summary>
    public async Task SetRetention(int room, int? keepCount, int? keepMinutes)
    {
        Throttle();
        if (keepCount is < 1 or > MaxKeepCount || keepMinutes is < 1 or > MaxKeepMinutes)
            throw new HubException("RetentionInvalid");
        var r = await db.VisibleRooms(Me).FirstOrDefaultAsync(x => x.Id == room) ?? throw new HubException("NotFound");
        if ((r.Open || r.OwnerId != Me) && !await CanModerateAsync())
            throw new HubException("AccessDenied");

        r.KeepCount = keepCount;
        r.KeepMinutes = keepMinutes;
        await db.SaveChangesAsync();
        await BroadcastRoomAsync(r);

        await Clients.SendDeletedAsync(await ChatRetention.PurgeAsync(db, storage, room));
    }

    // ---------- closed rooms ----------

    private static string CleanName(string? name)
    {
        name = string.Join(' ', (name ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        if (name.Length is 0 or > ChatRoom.MaxNameLength || name.Any(char.IsControl))
            throw new HubException("RoomName");
        return name;
    }

    /// <summary>Ids of these chat users (by user name); anyone without CHAT access is an error.</summary>
    private async Task<HashSet<string>> ChatUsersAsync(IEnumerable<string>? userNames)
    {
        var names = (userNames ?? []).Where(n => !string.IsNullOrWhiteSpace(n))
            .Select(n => users.NormalizeName(n.Trim())).Distinct().ToList();
        if (names.Count == 0) return [];
        var allowed = await ChatQueries.ChatUserIdsAsync(db);
        var found = await db.Users.Where(u => names.Contains(u.NormalizedUserName!)).Select(u => u.Id).ToListAsync();
        if (found.Count != names.Count || !found.All(allowed.Contains))
            throw new HubException("UserNotFound");
        return found.ToHashSet();
    }

    /// <summary>A closed room the caller is in and may manage (its owner, or a moderator).</summary>
    private async Task<ChatRoom> ManagedRoomAsync(int room)
    {
        var r = await db.VisibleRooms(Me).FirstOrDefaultAsync(x => x.Id == room) ?? throw new HubException("NotFound");
        if (r.Open) throw new HubException("RoomOpen");
        if (r.OwnerId != Me && !await CanModerateAsync())
            throw new HubException("AccessDenied");
        return r;
    }

    private async Task BroadcastRoomAsync(ChatRoom r) =>
        await Room(r.Id).SendAsync("room", (await ChatQueries.RoomDtosAsync(db, [r]))[0]);

    private async Task SyncAsync(IEnumerable<string> userIds)
    {
        foreach (var id in userIds.Distinct()) await groups.SyncUserAsync(db, id);
    }

    /// <summary>Creates a closed room with the caller as owner and member. Returns its id.</summary>
    public async Task<int> CreateRoom(string? name, string[]? members)
    {
        Throttle();
        name = CleanName(name);
        var me = Me;
        if (await db.ChatRooms.CountAsync(r => r.OwnerId == me) >= MaxOwnedRooms)
            throw new HubException("TooManyRooms");
        var ids = await ChatUsersAsync(members);
        ids.Add(me);

        // Room ids are not auto-generated (1 and 2 are seeded): take the next free one;
        // two rooms created at the same moment collide on the key - try again.
        for (var attempt = 0; ; attempt++)
        {
            var id = (await db.ChatRooms.MaxAsync(r => (int?)r.Id) ?? 0) + 1;
            var room = new ChatRoom { Id = id, Name = name, OwnerId = me };
            var now = DateTime.UtcNow;
            db.ChatRooms.Add(room);
            db.ChatRoomMembers.AddRange(ids.Select(u => new ChatRoomMember { RoomId = id, UserId = u, AddedUtc = now }));
            try
            {
                await db.SaveChangesAsync();
            }
            catch (DbUpdateException) when (attempt < 3)
            {
                db.ChangeTracker.Clear();
                continue;
            }
            await SyncAsync(ids);
            await BroadcastRoomAsync(room);
            return id;
        }
    }

    public async Task RenameRoom(int room, string? name)
    {
        Throttle();
        var r = await ManagedRoomAsync(room);
        r.Name = CleanName(name);
        await db.SaveChangesAsync();
        await BroadcastRoomAsync(r);
    }

    /// <summary>Invites chat users (by user name) into a closed room.</summary>
    public async Task AddMembers(int room, string[]? userNames)
    {
        var r = await ManagedRoomAsync(room);
        var ids = await ChatUsersAsync(userNames);
        var present = await db.ChatRoomMembers.Where(m => m.RoomId == room).Select(m => m.UserId).ToListAsync();
        var added = ids.Except(present).ToList();
        if (added.Count == 0) return;
        var now = DateTime.UtcNow;
        db.ChatRoomMembers.AddRange(added.Select(u => new ChatRoomMember { RoomId = room, UserId = u, AddedUtc = now }));
        await db.SaveChangesAsync();
        await SyncAsync(added); // first into the group, then the event: the new members get the room too
        await BroadcastRoomAsync(r);
    }

    /// <summary>Takes someone out of a closed room (oneself: same as LeaveRoom).</summary>
    public async Task RemoveMember(int room, string? userName)
    {
        var target = await users.FindByNameAsync(userName?.Trim() ?? "");
        if (target?.Id == Me)
        {
            await LeaveRoom(room);
            return;
        }
        var r = await ManagedRoomAsync(room);
        var member = target is null ? null
            : await db.ChatRoomMembers.FirstOrDefaultAsync(m => m.RoomId == room && m.UserId == target.Id);
        if (member is null) throw new HubException("UserNotFound");

        db.ChatRoomMembers.Remove(member);
        if (r.OwnerId == member.UserId) r.OwnerId = Me; // a moderator took the owner out
        await db.SaveChangesAsync();
        await SyncAsync([member.UserId]); // out of the group before anything else is said in the room
        await Clients.User(member.UserId).SendAsync("roomGone", room);
        await BroadcastRoomAsync(r);
    }

    /// <summary>
    /// Leaves a closed room. The owner's role passes to the longest-standing member; the last
    /// one out deletes the room with its history.
    /// </summary>
    public async Task LeaveRoom(int room)
    {
        var me = Me;
        var r = await db.VisibleRooms(me).FirstOrDefaultAsync(x => x.Id == room) ?? throw new HubException("NotFound");
        if (r.Open) throw new HubException("RoomOpen");
        var member = await db.ChatRoomMembers.FirstAsync(m => m.RoomId == room && m.UserId == me);
        var next = await db.ChatRoomMembers
            .Where(m => m.RoomId == room && m.UserId != me)
            .OrderBy(m => m.AddedUtc).ThenBy(m => m.UserId)
            .FirstOrDefaultAsync();
        if (next is null)
        {
            await DeleteRoomCoreAsync(r);
            return;
        }

        db.ChatRoomMembers.Remove(member);
        if (r.OwnerId == me || r.OwnerId is null) r.OwnerId = next.UserId;
        await db.SaveChangesAsync();
        await SyncAsync([me]);
        await Clients.User(me).SendAsync("roomGone", room);
        await BroadcastRoomAsync(r);
    }

    /// <summary>Deletes a closed room with all its messages and files (owner or moderator).</summary>
    public async Task DeleteRoom(int room) => await DeleteRoomCoreAsync(await ManagedRoomAsync(room));

    private async Task DeleteRoomCoreAsync(ChatRoom r)
    {
        var members = await ChatRetention.DeleteRoomAsync(db, storage, r);
        await Room(r.Id).SendAsync("roomGone", r.Id);
        await SyncAsync(members);
    }
}

/// <summary>Removes messages (and their attachment files) by the rooms' auto-delete rules.</summary>
public static class ChatRetention
{
    /// <summary>Applies the rules of one room (or all) and returns the deleted messages per room.</summary>
    public static async Task<List<ChatGone>> PurgeAsync(FalconDbContext db, FileStorage storage, int? roomId = null,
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
        return doomed.GroupBy(m => m.RoomId).Select(g => new ChatGone(g.Key, g.Select(m => m.Id).ToArray())).ToList();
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

    /// <summary>Deletes a closed room, its messages and files. Returns the ids of its (former) members.</summary>
    public static async Task<List<string>> DeleteRoomAsync(FalconDbContext db, FileStorage storage, ChatRoom room,
        CancellationToken ct = default)
    {
        var members = await db.ChatRoomMembers.Where(m => m.RoomId == room.Id).Select(m => m.UserId).ToListAsync(ct);
        var messages = await db.ChatMessages.Where(m => m.RoomId == room.Id).ToListAsync(ct);
        if (messages.Count > 0) await DeleteAsync(db, storage, messages, ct);
        db.ChatRooms.Remove(room); // members go with it (cascade)
        await db.SaveChangesAsync(ct);
        return members;
    }
}

/// <summary>
/// Every minute: deletes messages that got too old (the count rule runs on every send),
/// deletes closed rooms whose last member was deleted by the admin, and re-checks the room
/// groups of every open connection.
/// </summary>
public sealed class ChatRetentionService(IServiceScopeFactory scopes, FileStorage storage, ChatGroups groups,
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
                    await hub.Clients.SendDeletedAsync(await ChatRetention.PurgeAsync(db, storage, null, stoppingToken), stoppingToken);

                    var empty = await db.ChatRooms
                        .Where(r => !r.Open && !db.ChatRoomMembers.Any(m => m.RoomId == r.Id))
                        .ToListAsync(stoppingToken);
                    foreach (var r in empty) await ChatRetention.DeleteRoomAsync(db, storage, r, stoppingToken);

                    await groups.SyncAllAsync(db, stoppingToken);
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
        services.AddSingleton<ChatGroups>();
        services.AddHostedService<ChatRetentionService>();
        services.AddSingleton<ChatPresence>();
        services.AddHostedService<ChatPresenceService>();
        // Web Push: notifications to closed apps and pages (ChatPush.cs).
        services.AddSingleton<WebPushVapid>();
        services.AddSingleton<ChatPush>();
        services.AddHostedService(sp => sp.GetRequiredService<ChatPush>());
        services.AddSingleton<IUserNotifier>(sp => sp.GetRequiredService<ChatPush>()); // for other modules
        services.AddHttpClient(nameof(ChatPush), c => c.Timeout = TimeSpan.FromSeconds(15));
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/chat/history - the caller's rooms and the last 100 messages of each, plus the
        // chat's people (one request: Tor is slow).
        api.MapGet("/history", async (ClaimsPrincipal me, FalconDbContext db, ChatPresence presence) =>
        {
            var rooms = await db.VisibleRooms(me.UserId()!).OrderBy(r => r.Id).ToListAsync();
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
                await ChatQueries.RoomDtosAsync(db, rooms),
                messages.OrderBy(m => m.Id).Select(m => ChatMessageDto.From(m, admins)).ToArray(),
                await ChatQueries.PeopleAsync(db),
                await presence.SnapshotAsync(db, me.UserId()!));
        });

        // GET /api/chat/files/{id}/content[?download=true] - an attachment.
        // Visible to the room's users once sent; before that only to the uploader.
        api.MapGet("/files/{id:guid}/content", async (Guid id, bool? download, HttpContext http,
            ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
            await db.VisibleFileAsync(id, me.UserId()) is { } entry
                ? storage.Serve(http, entry, download == true)
                : Results.NotFound());

        // GET /api/chat/voice - can the server make voice messages from recorder apps small (ffmpeg)?
        api.MapGet("/voice", (VoiceCompressor voices) => new { compress = voices.Available, bitrates = VoiceCompressor.Bitrates });

        // ---------- the calendar (chat.js: click a day separator) ----------

        // GET /api/chat/days?room=1&tz=Europe/Kyiv - the days with messages: [{ day: "2026-11-17", count: 34 }].
        // tz = the user's time zone, so "a day" is the user's day, in summer and winter time alike.
        // The database counts per quarter of an hour (no messages are loaded): every zone's midnight falls on one.
        api.MapGet("/days", async (int room, string? tz, ClaimsPrincipal me, FalconDbContext db) =>
        {
            if (!await db.CanSeeRoomAsync(me.UserId()!, room))
                return Results.NotFound();
            var zone = TimeZones.Find(tz);
            var quarters = await db.Database.SqlQuery<ChatQuarter>(
                    $"SELECT CAST(strftime('%s', TimeUtc) AS INTEGER) / 900 AS Quarter, COUNT(*) AS Count FROM ChatMessages WHERE RoomId = {room} GROUP BY 1 ORDER BY 1")
                .ToListAsync();
            return Results.Ok(quarters
                .GroupBy(q => DateOnly.FromDateTime(TimeZoneInfo.ConvertTime(DateTimeOffset.FromUnixTimeSeconds(q.Quarter * 900), zone).DateTime))
                .Select(g => new ChatDayDto(g.Key.ToString("yyyy-MM-dd"), g.Sum(q => q.Count))));
        });

        // GET /api/chat/from?room=1&day=2026-10-03&tz=Europe/Kyiv&before=250 - every message of a room from
        // that day up to (not including) message "before": the calendar jumps to an old day, and
        // the list stays one piece (the page then has everything from that day on).
        api.MapGet("/from", async (int room, string day, string? tz, long before, ClaimsPrincipal me, FalconDbContext db) =>
        {
            if (!await db.CanSeeRoomAsync(me.UserId()!, room))
                return Results.NotFound();
            if (!DateOnly.TryParseExact(day, "yyyy-MM-dd", out var date))
                return Results.BadRequest();
            const int max = 3000;
            var start = TimeZones.StartOfDayUtc(date, TimeZones.Find(tz));
            var messages = await db.ChatMessages
                .Where(m => m.RoomId == room && m.Id < before && m.TimeUtc >= start)
                .WithDetails()
                .OrderBy(m => m.Id)
                .Take(max + 1)
                .ToListAsync();
            if (messages.Count > max)
                return ApiErrors.Problem("TooFar", "Too many messages since that day", StatusCodes.Status409Conflict);
            var first = messages.Count > 0 ? messages[0].Id : before;
            var more = await db.ChatMessages.AnyAsync(m => m.RoomId == room && m.Id < first);
            var admins = await ChatQueries.AdminIdsAsync(db);
            return Results.Ok(new ChatOlderDto(messages.Select(m => ChatMessageDto.From(m, admins)).ToArray(), more));
        });

        // GET /api/chat/older?room=1&before=250 - the 100 messages of a room before that id
        // (scrolling up loads the history page by page; the first page comes with /history).
        api.MapGet("/older", async (int room, long before, ClaimsPrincipal me, FalconDbContext db) =>
        {
            if (!await db.CanSeeRoomAsync(me.UserId()!, room))
                return Results.NotFound();
            const int page = 100;
            var older = await db.ChatMessages
                .Where(m => m.RoomId == room && m.Id < before)
                .WithDetails()
                .OrderByDescending(m => m.Id)
                .Take(page + 1) // one extra = "there is more"
                .ToListAsync();
            var admins = await ChatQueries.AdminIdsAsync(db);
            return Results.Ok(new ChatOlderDto(
                older.Take(page).OrderBy(m => m.Id).Select(m => ChatMessageDto.From(m, admins)).ToArray(),
                older.Count > page));
        });

        // GET /api/chat/music - every music file sent to the rooms the caller sees, newest first
        // (the MUSIC tab: one playlist of everything, like the old VK). Voice messages are not music.
        api.MapGet("/music", async (ClaimsPrincipal me, FalconDbContext db) =>
        {
            var rooms = db.VisibleRooms(me.UserId()!).Select(r => r.Id);
            var files = await db.Files
                .Where(f => f.Scope == FileScope.Chat && f.ChatMessageId != null && f.Status == FileStatus.Ready &&
                            f.ContentType.StartsWith("audio/") && !f.FileName.StartsWith("voice-") &&
                            rooms.Contains(f.ChatMessage!.RoomId))
                .Include(f => f.ChatMessage)
                .OrderByDescending(f => f.ChatMessageId)
                .Take(1000)
                .ToListAsync();
            return files.Select(f => new MusicTrackDto(AttachmentDto.From(f), f.ChatMessage!.Id, f.ChatMessage.RoomId,
                f.ChatMessage.UserName, f.ChatMessage.TimeUtc));
        });

        // ---------- Web Push (ChatPush.cs) ----------

        // GET /api/chat/push/key - the key browsers subscribe with, and whether push is on at all
        // (an admin can switch it off: USERS -> SERVER; devices then notify only from an open page).
        api.MapGet("/push/key", (WebPushVapid vapid, ServerSettings settings) =>
            new { key = settings.PushEnabled ? vapid.PublicKey : null, enabled = settings.PushEnabled });

        // POST /api/chat/push { endpoint, keys: { p256dh, auth }, prefs } - this device wants
        // notifications (also to update its settings: same endpoint = same device).
        api.MapPost("/push", async (PushSubscribeRequest req, ClaimsPrincipal me, FalconDbContext db, ServerSettings settings) =>
        {
            if (!settings.PushEnabled)
                return ApiErrors.Problem("PushDisabled", "Push notifications are switched off on this server", StatusCodes.Status409Conflict);
            if (!ChatPush.IsPushService(req.Endpoint) || req.Keys is null ||
                !ValidKey(req.Keys.P256dh, 65) || !ValidKey(req.Keys.Auth, 16))
                return Results.BadRequest();
            var userId = me.UserId()!;
            var prefs = JsonSerializer.Serialize(req.Prefs ?? new ChatPushPrefs(null, null, null), JsonSerializerOptions.Web);
            if (prefs.Length > 4096) return Results.BadRequest();

            // The same device may have been someone else's before (logged out, other user in).
            var s = await db.PushSubscriptions.FirstOrDefaultAsync(x => x.Endpoint == req.Endpoint);
            if (s is null)
            {
                s = new PushSubscription { Endpoint = req.Endpoint!, CreatedUtc = DateTime.UtcNow };
                db.PushSubscriptions.Add(s);
            }
            s.UserId = userId;
            s.P256dh = req.Keys.P256dh;
            s.Auth = req.Keys.Auth;
            s.Prefs = prefs;
            await db.SaveChangesAsync();

            // Too many devices (old phones never unsubscribed): the oldest go.
            var extra = await db.PushSubscriptions.Where(x => x.UserId == userId)
                .OrderByDescending(x => x.CreatedUtc).Skip(ChatPush.MaxDevicesPerUser).ToListAsync();
            if (extra.Count > 0) { db.PushSubscriptions.RemoveRange(extra); await db.SaveChangesAsync(); }
            return Results.NoContent();
        });

        // POST /api/chat/push/remove { endpoint } - this device no longer wants notifications.
        api.MapPost("/push/remove", async (PushEndpointRequest req, ClaimsPrincipal me, FalconDbContext db) =>
        {
            var userId = me.UserId();
            await db.PushSubscriptions.Where(x => x.Endpoint == req.Endpoint && x.UserId == userId).ExecuteDeleteAsync();
            return Results.NoContent();
        });

        // POST /api/chat/push/test { endpoint } - one notification to this device now.
        // { status } = the push service's answer (201 = accepted).
        api.MapPost("/push/test", async (PushEndpointRequest req, ClaimsPrincipal me, FalconDbContext db, ChatPush push, ServerSettings settings) =>
        {
            if (!settings.PushEnabled)
                return ApiErrors.Problem("PushDisabled", "Push notifications are switched off on this server", StatusCodes.Status409Conflict);
            var userId = me.UserId();
            // Each test makes the board call the push service: a few per minute are plenty.
            using (var lease = PushTestLimiter.AttemptAcquire(userId ?? ""))
                if (!lease.IsAcquired) return Results.StatusCode(StatusCodes.Status429TooManyRequests);
            var s = await db.PushSubscriptions.FirstOrDefaultAsync(x => x.Endpoint == req.Endpoint && x.UserId == userId);
            return s is null ? Results.NotFound() : Results.Ok(new { status = await push.TestAsync(s) });
        });

        // GET /api/chat/files/{id}/cover - the cover picture of a music file (same access rule).
        api.MapGet("/files/{id:guid}/cover", async (Guid id, HttpContext http,
            ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
            await db.VisibleFileAsync(id, me.UserId()) is { } entry
                ? storage.ServeCover(http, entry)
                : Results.NotFound());
    }

    private static readonly PartitionedRateLimiter<string> PushTestLimiter =
        PartitionedRateLimiter.Create<string, string>(id => RateLimitPartition.GetFixedWindowLimiter(id,
            _ => new FixedWindowRateLimiterOptions { PermitLimit = 5, Window = TimeSpan.FromMinutes(1), QueueLimit = 0 }));

    /// <summary>A base64url key of the expected length (a device's push keys).</summary>
    private static bool ValidKey(string? text, int bytes)
    {
        if (string.IsNullOrEmpty(text) || text.Length > 128) return false;
        try { return WebPushCrypto.FromBase64Url(text).Length == bytes; }
        catch (FormatException) { return false; }
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChatHub>("/hubs/chat").RequireAuthorization(policy);
    }
}
