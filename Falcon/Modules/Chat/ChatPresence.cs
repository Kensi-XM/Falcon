using Falcon.Data;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Chat;

/// <param name="Status">What the others see: online | away | busy | offline.</param>
/// <param name="Mode">auto (detected) | online (set by hand, until Until) | away | busy | invisible
/// (only the user themself gets "invisible"; the others get auto + offline).</param>
/// <param name="Until">When a status set by hand switches back to auto (null = until changed).</param>
/// <param name="LastSeen">Last time the user really had Falcon open (not updated while invisible).</param>
public record ChatPresenceDto(string User, string Status, string Mode, DateTime? Until, DateTime? LastSeen);

/// <summary>
/// Who is online in the chat.
///
/// Detected: a user with Falcon open in any tab has a chat connection (SignalR - the same over
/// Tor, Cloudflare and the LAN; SignalR's own pings notice a dead one within ~30 s). Each tab
/// also reports whether it is in use: visible and touched in the last few minutes
/// (chat-session.js). At least one tab in use = online, tabs open but not in use = away,
/// no tab = offline. A connection that drops stays counted for <see cref="Grace"/>, so Tor
/// reconnecting does not make people blink offline.
///
/// Set by hand (when detecting cannot work, e.g. a phone that closes the page in the
/// background): online for some minutes (then back to detected), away, busy, invisible.
/// The mode is kept in the database; connections only in memory.
/// </summary>
public sealed class ChatPresence(IHubContext<ChatHub> hub)
{
    public static readonly TimeSpan Grace = TimeSpan.FromSeconds(45);
    public static readonly string[] Modes = ["auto", "online", "away", "busy", "invisible"];
    public const int MaxMinutes = 7 * 24 * 60;
    private static readonly TimeSpan FlushEvery = TimeSpan.FromMinutes(2);

    private sealed class Entry(string userId, string userName)
    {
        public string UserId { get; } = userId;
        public string UserName { get; set; } = userName;
        public Dictionary<string, bool> Connections { get; } = []; // connection id -> tab in use
        public DateTime? LeftUtc { get; set; }                       // when the last one closed
        public string Mode { get; set; } = "auto";
        public DateTime? Until { get; set; }
        public DateTime? LastSeen { get; set; }
        public DateTime? LastSeenSaved { get; set; }
        public string Shown { get; set; } = "offline";              // last status sent out
    }

    private readonly Dictionary<string, Entry> _users = [];
    private readonly Lock _lock = new();

    // ---------- status ----------

    private static string Status(Entry e, DateTime now)
    {
        if (e.Mode == "invisible") return "offline";
        if (e.Mode == "online") return "online"; // by hand: trusted until it runs out
        if (e.Connections.Count == 0)
            return e.LeftUtc is { } left && now - left < Grace ? e.Shown : "offline";
        if (e.Mode is "away" or "busy") return e.Mode;
        return e.Connections.Values.Any(inUse => inUse) ? "online" : "away";
    }

    private static ChatPresenceDto Own(Entry e, DateTime now) => new(e.UserName, Status(e, now), e.Mode, e.Until, e.LastSeen);

    private static ChatPresenceDto Public(Entry e, DateTime now) => e.Mode == "invisible"
        ? new(e.UserName, "offline", "auto", null, e.LastSeen)
        : Own(e, now);

    // ---------- loading from the database ----------

    private sealed record Row(string Id, string UserName, string? Mode, DateTime? Until, DateTime? LastSeen);

    private Entry Get(Row row)
    {
        if (_users.TryGetValue(row.Id, out var e)) { e.UserName = row.UserName; return e; }
        e = new Entry(row.Id, row.UserName)
        {
            Mode = Modes.Contains(row.Mode) ? row.Mode! : "auto",
            Until = row.Until,
            LastSeen = row.LastSeen,
            LastSeenSaved = row.LastSeen,
        };
        _users[row.Id] = e;
        return e;
    }

    private static async Task<Row?> RowAsync(FalconDbContext db, string userId) =>
        await db.Users.Where(u => u.Id == userId)
            .Select(u => new Row(u.Id, u.UserName!, u.PresenceMode, u.PresenceUntilUtc, u.LastSeenUtc))
            .FirstOrDefaultAsync();

    /// <summary>Everyone with chat access, as the caller may see them (for /api/chat/history).</summary>
    public async Task<ChatPresenceDto[]> SnapshotAsync(FalconDbContext db, string me)
    {
        var ids = await ChatQueries.ChatUserIdsAsync(db);
        var rows = await db.Users.Where(u => ids.Contains(u.Id))
            .Select(u => new Row(u.Id, u.UserName!, u.PresenceMode, u.PresenceUntilUtc, u.LastSeenUtc))
            .ToListAsync();
        var now = DateTime.UtcNow;
        lock (_lock)
            return rows.Select(r => Get(r) is var e && e.UserId == me ? Own(e, now) : Public(e, now)).ToArray();
    }

    // ---------- events from the hub ----------

    /// <summary>"Last seen" = now (not while invisible). Also every tick while connected.</summary>
    private static void Seen(Entry e)
    {
        if (e.Mode != "invisible") e.LastSeen = DateTime.UtcNow;
    }

    public async Task ConnectedAsync(FalconDbContext db, string connectionId, string userId)
    {
        var row = await RowAsync(db, userId);
        if (row is null) return;
        lock (_lock)
        {
            var e = Get(row);
            e.Connections[connectionId] = true; // the tab reports its real state right after
            e.LeftUtc = null;
            Seen(e);
        }
        await PublishAsync(userId);
    }

    public async Task DisconnectedAsync(string connectionId, string userId)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var e) || !e.Connections.Remove(connectionId)) return;
            Seen(e);
            if (e.Connections.Count == 0) e.LeftUtc = DateTime.UtcNow; // offline only after the grace time (Tick)
        }
        await PublishAsync(userId);
    }

    /// <summary>A tab says whether it is in use (visible and touched lately).</summary>
    public async Task ActivityAsync(string connectionId, string userId, bool inUse)
    {
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var e) || !e.Connections.ContainsKey(connectionId)) return;
            e.Connections[connectionId] = inUse;
            Seen(e);
        }
        await PublishAsync(userId);
    }

    /// <summary>A status set by hand; minutes = how long (null = until changed; required for "online").</summary>
    public async Task SetModeAsync(FalconDbContext db, string userId, string mode, int? minutes)
    {
        DateTime? until = minutes is int m ? DateTime.UtcNow.AddMinutes(m) : null;
        if (mode == "auto") until = null;
        var row = await RowAsync(db, userId);
        if (row is null) return;
        lock (_lock)
        {
            var e = Get(row);
            e.Mode = mode;
            e.Until = until;
        }
        await db.Users.Where(u => u.Id == userId)
            .ExecuteUpdateAsync(s => s.SetProperty(u => u.PresenceMode, mode == "auto" ? null : mode)
                                      .SetProperty(u => u.PresenceUntilUtc, until));
        await PublishAsync(userId, force: true);
    }

    /// <summary>
    /// No push notification for this user (ChatPush): "do not disturb", or Falcon open and in
    /// use right now - that page notifies by itself.
    /// </summary>
    public bool SkipPush(string userId)
    {
        lock (_lock)
            return _users.TryGetValue(userId, out var e) && (e.Mode == "busy" || e.Connections.Values.Any(inUse => inUse));
    }

    // ---------- every few seconds (ChatPresenceService) ----------

    /// <summary>
    /// Ends grace times and statuses set by hand that ran out, notes "last seen" of the people
    /// with Falcon open, sends what changed, saves to the database what needs saving.
    /// </summary>
    public async Task TickAsync(FalconDbContext db, CancellationToken ct)
    {
        var now = DateTime.UtcNow;
        var expired = new List<string>();
        var seen = new List<(string Id, DateTime At)>();
        var changed = new List<string>();
        lock (_lock)
        {
            foreach (var e in _users.Values)
            {
                if (e.Until is { } until && until <= now)
                {
                    e.Mode = "auto";
                    e.Until = null;
                    expired.Add(e.UserId);
                    changed.Add(e.UserId);
                }
                if (e.Connections.Count > 0 && e.Mode != "invisible") e.LastSeen = now;
                // Saved now and then while online, and once more when they leave.
                if (e.LastSeen is { } last && last != e.LastSeenSaved &&
                    (e.Connections.Count == 0 || e.LastSeenSaved is null || now - e.LastSeenSaved >= FlushEvery))
                {
                    e.LastSeenSaved = last;
                    seen.Add((e.UserId, last));
                }
                if (Status(e, now) != e.Shown) changed.Add(e.UserId);
            }
        }

        foreach (var id in expired)
            await db.Users.Where(u => u.Id == id)
                .ExecuteUpdateAsync(s => s.SetProperty(u => u.PresenceMode, (string?)null)
                                          .SetProperty(u => u.PresenceUntilUtc, (DateTime?)null), ct);
        foreach (var (id, at) in seen)
            await db.Users.Where(u => u.Id == id).ExecuteUpdateAsync(s => s.SetProperty(u => u.LastSeenUtc, at), ct);
        foreach (var id in changed.Distinct())
            await PublishAsync(id, force: true);
    }

    // ---------- sending ----------

    /// <summary>
    /// Sends the user's status when it changed (force: also when only the mode / time changed):
    /// to everyone the public view, to the user's own tabs the real one (e.g. "invisible").
    /// </summary>
    private async Task PublishAsync(string userId, bool force = false)
    {
        ChatPresenceDto own, pub;
        lock (_lock)
        {
            if (!_users.TryGetValue(userId, out var e)) return;
            var now = DateTime.UtcNow;
            var status = Status(e, now);
            if (!force && status == e.Shown) return;
            e.Shown = status;
            own = Own(e, now);
            pub = Public(e, now);
        }
        await hub.Clients.All.SendAsync("presence", pub);
        if (own != pub) await hub.Clients.User(userId).SendAsync("presence", own);
    }
}

/// <summary>Runs <see cref="ChatPresence.TickAsync"/> every 10 seconds.</summary>
public sealed class ChatPresenceService(IServiceScopeFactory scopes, ChatPresence presence,
    ILogger<ChatPresenceService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                try
                {
                    using var scope = scopes.CreateScope();
                    await presence.TickAsync(scope.ServiceProvider.GetRequiredService<FalconDbContext>(), stoppingToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "Chat presence update failed");
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }
}
