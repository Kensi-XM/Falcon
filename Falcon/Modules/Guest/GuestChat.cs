using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.RateLimiting;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.DataProtection;

namespace Falcon.Modules.Guest;

/// <summary>Tag = a short mark of the browser that wrote it: a nickname alone could be anybody's.</summary>
public sealed record GuestMessage(long Id, string Nick, string Tag, string Text, DateTime Time);

/// <summary>
/// The guest chat on the login page. A world of its own on purpose: it does not know the database,
/// the users, the inner chat or the uploaded files, so there is nothing here to break out to.
/// Text only. The last messages are kept in memory and in guest-chat.json (bounded: strangers
/// can't fill the disk).
/// </summary>
public sealed class GuestChat : IDisposable
{
    public const int MaxNick = 24;
    public const int MaxText = 1000;
    private const int MaxMessages = 300;
    private const int MaxPerRead = 100; // a stranger can ask again and again: keep one answer small
    private static readonly TimeSpan KeepFor = TimeSpan.FromDays(30);
    private const string CookieName = "falcon.guest";

    private const int MaxBanned = 500;

    private sealed record Saved(long LastId, List<GuestMessage> Messages, List<string>? Banned = null);
    private sealed record Visitor(string Id, DateTimeOffset Since);

    private readonly Lock _lock = new();
    private readonly Lock _fileLock = new();
    private readonly string _file;
    private readonly ILogger<GuestChat> _logger;
    private readonly IDataProtector _protector;
    private readonly List<GuestMessage> _messages = [];
    private readonly List<string> _banned = []; // tags
    private readonly GuestWork _work;
    private long _lastId;
    private bool _savePending;
    // Changes when messages disappear: pages then load the list anew instead of only what is new.
    private long _revision = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    // Over Tor every visitor has the same address, so nothing here counts addresses. One shared limit
    // would let a flooder use it up for all; instead: each browser has its own limit, a new browser
    // must do some work first (GuestWork), and when the chat is busy the quiet ones go first (FairShare).
    private readonly PartitionedRateLimiter<string> _perGuest = PartitionedRateLimiter.Create<string, string>(id =>
        RateLimitPartition.GetTokenBucketLimiter(id, _ => new TokenBucketRateLimiterOptions
        {
            TokenLimit = 5, TokensPerPeriod = 1, ReplenishmentPeriod = TimeSpan.FromSeconds(3), QueueLimit = 0,
        }));
    private static readonly TimeSpan KnownAfter = TimeSpan.FromDays(1);
    private readonly FairShare _newcomers = new();
    private readonly FairShare _known = new(); // here since yesterday: a flood of new guests can't touch them

    public GuestChat(FalconPaths paths, IDataProtectionProvider dataProtection, ILogger<GuestChat> logger)
    {
        _file = Path.Combine(paths.DataDirectory, "guest-chat.json");
        _logger = logger;
        _protector = dataProtection.CreateProtector("Falcon.GuestChat.v1");
        _work = new GuestWork(dataProtection);
        try
        {
            if (File.Exists(_file) && JsonSerializer.Deserialize<Saved>(File.ReadAllText(_file)) is { } saved)
            {
                _messages.AddRange(saved.Messages ?? []);
                _lastId = saved.LastId;
                _banned.AddRange(saved.Banned ?? []);
            }
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            logger.LogWarning(ex, "{File} could not be read - the guest chat starts empty", _file);
        }
    }

    /// <summary>Messages after an id; all of them if the reader's revision is an old one.</summary>
    public (long Revision, List<GuestMessage> Messages) Read(long after, long revision)
    {
        lock (_lock)
        {
            Prune();
            return (_revision, _messages.Where(m => revision != _revision || m.Id > after).TakeLast(MaxPerRead).ToList());
        }
    }

    /// <summary>Everything that is kept (for the admin).</summary>
    public List<GuestMessage> All()
    {
        lock (_lock)
        {
            Prune();
            return [.. _messages];
        }
    }

    public enum Refusal { None, WorkNeeded, TooMany, Banned }

    public (GuestMessage? Message, Refusal Refusal) Add(HttpContext http, string nick, string text, string? work, long answer)
    {
        var guest = GuestOf(http.Request);
        if (guest is null)
        {
            if (!_work.Accept(work, answer))
                return (null, Refusal.WorkNeeded);
            guest = new Visitor(RandomNumberGenerator.GetHexString(32), DateTimeOffset.UtcNow);
            var value = _protector.Protect($"{guest.Id}|{guest.Since.ToUnixTimeSeconds()}");
            http.Response.Cookies.Append(CookieName, value, new CookieOptions
            {
                HttpOnly = true,
                SameSite = SameSiteMode.Strict,
                Secure = http.Request.IsHttps,
                Path = "/api/guest", // never sent to the rest of Falcon
                Expires = DateTimeOffset.UtcNow.AddDays(30),
            });
        }

        var tag = Tag(guest.Id);
        lock (_lock)
            if (_banned.Contains(tag)) return (null, Refusal.Banned);
        using (var own = _perGuest.AttemptAcquire(guest.Id))
            if (!own.IsAcquired) return (null, Refusal.TooMany);

        lock (_lock)
        {
            var share = DateTimeOffset.UtcNow - guest.Since > KnownAfter ? _known : _newcomers;
            if (!share.Take(tag))
                return (null, Refusal.TooMany);
            var message = new GuestMessage(++_lastId, nick, tag, text, DateTime.UtcNow);
            _messages.Add(message);
            Prune();
            SaveSoon();
            return (message, Refusal.None);
        }
    }

    /// <summary>
    /// Who may write in the last minute's rush: anybody while it is calm, then only those who wrote
    /// little themselves. A few loud browsers can't silence the others.
    /// </summary>
    private sealed class FairShare
    {
        private const int Calm = 60, Quiet = 2, Most = 180;
        private readonly Queue<(DateTime Time, string Tag)> _minute = new();

        public bool Take(string tag)
        {
            var now = DateTime.UtcNow;
            while (_minute.TryPeek(out var first) && now - first.Time > TimeSpan.FromMinutes(1))
                _minute.Dequeue();
            if (_minute.Count >= Most || _minute.Count >= Calm && _minute.Count(m => m.Tag == tag) >= Quiet)
                return false;
            _minute.Enqueue((now, tag));
            return true;
        }
    }

    public bool Delete(long id)
    {
        lock (_lock)
        {
            if (_messages.RemoveAll(m => m.Id == id) == 0)
                return false;
            _revision++;
            SaveSoon();
            return true;
        }
    }

    /// <summary>Deletes everything this guest wrote and takes nothing more from that browser.</summary>
    public void Ban(string tag)
    {
        lock (_lock)
        {
            if (!_banned.Contains(tag)) _banned.Add(tag);
            if (_banned.Count > MaxBanned) _banned.RemoveAt(0);
            _messages.RemoveAll(m => m.Tag == tag);
            _revision++;
            SaveSoon();
        }
    }

    public void Clear()
    {
        lock (_lock)
        {
            _messages.Clear();
            _revision++;
            SaveSoon();
        }
    }

    /// <summary>The mark this browser's messages carry; null = it has not written yet.</summary>
    public string? TagOf(HttpRequest request) => GuestOf(request) is { } guest ? Tag(guest.Id) : null;

    /// <summary>The small sum a new browser does before its first message (GuestWork.cs).</summary>
    public GuestWork.Task NewWork() => _work.Create();

    private static string Tag(string guest) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(guest)))[..6];

    private Visitor? GuestOf(HttpRequest request)
    {
        if (!request.Cookies.TryGetValue(CookieName, out var cookie) || cookie.Length is 0 or > 1024)
            return null;
        try
        {
            var parts = _protector.Unprotect(cookie).Split('|'); // id | since (missing in the first cookies)
            return new Visitor(parts[0], parts.Length > 1 && long.TryParse(parts[1], out var since)
                ? DateTimeOffset.FromUnixTimeSeconds(since) : DateTimeOffset.UtcNow);
        }
        catch (CryptographicException) { return null; } // forged or from old keys
    }

    /// <summary>
    /// One line of plain text: no control characters, no invisible or direction-changing ones
    /// (they can make a text look like another), no towers of accents.
    /// </summary>
    public static string Clean(string? text)
    {
        var result = new StringBuilder();
        var space = false;
        var marks = 0;
        foreach (var rune in (text ?? "").EnumerateRunes())
        {
            var category = Rune.GetUnicodeCategory(rune);
            if (Rune.IsWhiteSpace(rune) || category == UnicodeCategory.Control)
            {
                space = result.Length > 0;
                continue;
            }
            const int emojiJoiner = 0x200D;
            if (category is UnicodeCategory.Format or UnicodeCategory.PrivateUse or UnicodeCategory.OtherNotAssigned &&
                rune.Value != emojiJoiner)
                continue;
            marks = category is UnicodeCategory.NonSpacingMark or UnicodeCategory.EnclosingMark ? marks + 1 : 0;
            if (marks > 2)
                continue;
            if (space) result.Append(' ');
            space = false;
            result.Append(rune.ToString());
        }
        return result.ToString();
    }

    /// <summary>Is there anything to see? Some letters and symbols are blank (Hangul fillers, empty Braille).</summary>
    public static bool Visible(string text) => text.EnumerateRunes().Any(r =>
        r.Value is not (0x200D or 0x115F or 0x1160 or 0x3164 or 0xFFA0 or 0x2800) &&
        (Rune.IsLetterOrDigit(r) || Rune.IsPunctuation(r) || Rune.IsSymbol(r)));

    private void Prune()
    {
        if (_messages.Count > MaxMessages)
            _messages.RemoveRange(0, _messages.Count - MaxMessages);
        var oldest = DateTime.UtcNow - KeepFor;
        _messages.RemoveAll(m => m.Time < oldest);
    }

    /// <summary>Several messages in a row = one write.</summary>
    private void SaveSoon()
    {
        if (_savePending) return;
        _savePending = true;
        _ = Task.Delay(TimeSpan.FromSeconds(2)).ContinueWith(_ => Save(), TaskScheduler.Default);
    }

    private void Save()
    {
        lock (_fileLock)
        {
            string json;
            lock (_lock)
            {
                if (!_savePending) return;
                _savePending = false;
                json = JsonSerializer.Serialize(new Saved(_lastId, _messages, _banned));
            }
            try
            {
                var temp = _file + ".tmp"; // a crash mid-write never leaves half a file
                File.WriteAllText(temp, json);
                File.Move(temp, _file, overwrite: true);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "The guest chat could not be saved");
            }
        }
    }

    public void Dispose()
    {
        Save(); // stopping: what the delay still holds
        _perGuest.Dispose();
    }
}
