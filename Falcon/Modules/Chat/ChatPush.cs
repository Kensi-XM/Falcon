using System.Buffers.Binary;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Storage;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Chat;

// =====================================================================
// Web Push: chat notifications that reach a device even when Falcon is closed there - a phone
// freezes a page or an installed app as soon as it goes to the background, so its own chat
// connection (and the notifications it shows, notify.js) stop there.
//
//   1. The browser subscribes at its vendor's push service (Google for Chrome/Edge on Android,
//      Microsoft for Edge on Windows, Mozilla, Apple) and gives Falcon the URL + its keys.
//   2. For a new message Falcon encrypts a small notification for that device (RFC 8291 - the
//      push service cannot read it), signs the request with its own key (VAPID, RFC 8292)
//      and posts it there.
//   3. The service delivers it; the service worker (sw.js) shows it.
// Tor Browser has no push: there the page itself notifies while it is open.
// =====================================================================

public record PushKeys(string P256dh, string Auth);

/// <summary>A device's notification settings, sent along with its subscription (notify.js).</summary>
/// <param name="Rooms">room id -> all | mentions | off (missing = all).</param>
/// <param name="Preview">text | sender | none.</param>
/// <param name="Lang">en | ru - the language of the notification texts.</param>
public record ChatPushPrefs(Dictionary<string, string>? Rooms, string? Preview, string? Lang);

public record PushSubscribeRequest(string? Endpoint, PushKeys? Keys, ChatPushPrefs? Prefs);
public record PushEndpointRequest(string? Endpoint);

/// <summary>RFC 8291 message encryption ("aes128gcm" content coding, RFC 8188).</summary>
public static class WebPushCrypto
{
    /// <summary>Encrypts a payload for one device (uaPublic = its 65-byte P-256 key, auth = its 16-byte secret).</summary>
    public static byte[] Encrypt(byte[] payload, byte[] uaPublic, byte[] authSecret)
    {
        using var serverKey = ECDiffieHellman.Create(ECCurve.NamedCurves.nistP256);
        return Encrypt(payload, uaPublic, authSecret, serverKey, RandomNumberGenerator.GetBytes(16));
    }

    /// <summary>The same with a given one-time key and salt (for checking against the RFC's example).</summary>
    public static byte[] Encrypt(byte[] payload, byte[] uaPublic, byte[] authSecret, ECDiffieHellman serverKey, byte[] salt)
    {
        if (uaPublic.Length != 65 || uaPublic[0] != 4) throw new ArgumentException("Bad device key");
        using var device = ECDiffieHellman.Create(new ECParameters
        {
            Curve = ECCurve.NamedCurves.nistP256,
            Q = new ECPoint { X = uaPublic[1..33], Y = uaPublic[33..65] },
        });
        var asPublic = RawPublicKey(serverKey.ExportParameters(false));
        var shared = serverKey.DeriveRawSecretAgreement(device.PublicKey);

        // IKM = HKDF(auth, shared, "WebPush: info" || 0 || ua_public || as_public)
        var prkKey = HMACSHA256.HashData(authSecret, shared);
        var keyInfo = Concat(Encoding.ASCII.GetBytes("WebPush: info\0"), uaPublic, asPublic, [1]);
        var ikm = HMACSHA256.HashData(prkKey, keyInfo);

        var prk = HMACSHA256.HashData(salt, ikm);
        var cek = HMACSHA256.HashData(prk, Concat(Encoding.ASCII.GetBytes("Content-Encoding: aes128gcm\0"), [1]))[..16];
        var nonce = HMACSHA256.HashData(prk, Concat(Encoding.ASCII.GetBytes("Content-Encoding: nonce\0"), [1]))[..12];

        var plain = Concat(payload, [2]); // 2 = last (and only) record, no padding
        var cipher = new byte[plain.Length];
        var tag = new byte[16];
        using (var gcm = new AesGcm(cek, 16)) gcm.Encrypt(nonce, plain, cipher, tag);

        // Header: salt(16) | record size(4) | key id length(1) | key id = as_public(65)
        var header = new byte[16 + 4 + 1];
        salt.CopyTo(header, 0);
        BinaryPrimitives.WriteUInt32BigEndian(header.AsSpan(16), 4096);
        header[20] = (byte)asPublic.Length;
        return Concat(header, asPublic, cipher, tag);
    }

    public static byte[] RawPublicKey(ECParameters p) => Concat([4], p.Q.X!, p.Q.Y!);

    public static string Base64Url(byte[] data) => Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    public static byte[] FromBase64Url(string text)
    {
        var s = text.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(s.PadRight(s.Length + (4 - s.Length % 4) % 4, '='));
    }

    private static byte[] Concat(params byte[][] parts)
    {
        var result = new byte[parts.Sum(p => p.Length)];
        var at = 0;
        foreach (var p in parts) { p.CopyTo(result, at); at += p.Length; }
        return result;
    }
}

/// <summary>
/// Falcon's own push key (VAPID): proves to the push services that the messages come from the
/// server the device subscribed at. Made once, kept in the data folder (webpush-vapid.pem).
/// </summary>
public sealed class WebPushVapid
{
    private readonly ECDsa _key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
    private readonly string _subject;
    private readonly Dictionary<string, (string Header, DateTime Until)> _cache = [];
    private readonly Lock _lock = new();

    public WebPushVapid(FalconPaths paths, IConfiguration configuration)
    {
        // Contact for the push services (they may write there when something is wrong).
        _subject = configuration["Falcon:Push:Subject"] is { Length: > 0 } s ? s : "mailto:falcon@localhost";
        var file = Path.Combine(paths.DataDirectory, "webpush-vapid.pem");
        if (File.Exists(file))
        {
            _key.ImportFromPem(File.ReadAllText(file));
        }
        else
        {
            File.WriteAllText(file, _key.ExportECPrivateKeyPem());
            if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        }
        PublicKey = WebPushCrypto.Base64Url(WebPushCrypto.RawPublicKey(_key.ExportParameters(false)));
    }

    /// <summary>The key browsers subscribe with (applicationServerKey).</summary>
    public string PublicKey { get; }

    /// <summary>The Authorization header for a push service: a signed token for its address, reused for a while.</summary>
    public string Authorization(Uri endpoint)
    {
        var audience = $"{endpoint.Scheme}://{endpoint.Authority}";
        lock (_lock)
        {
            if (_cache.TryGetValue(audience, out var cached) && cached.Until > DateTime.UtcNow) return cached.Header;
            var expires = DateTimeOffset.UtcNow.AddHours(12);
            var header = WebPushCrypto.Base64Url(Encoding.UTF8.GetBytes("""{"typ":"JWT","alg":"ES256"}"""));
            var claims = WebPushCrypto.Base64Url(JsonSerializer.SerializeToUtf8Bytes(new Dictionary<string, object>
            {
                ["aud"] = audience, ["exp"] = expires.ToUnixTimeSeconds(), ["sub"] = _subject,
            }));
            var signature = _key.SignData(Encoding.ASCII.GetBytes($"{header}.{claims}"), HashAlgorithmName.SHA256);
            var value = $"vapid t={header}.{claims}.{WebPushCrypto.Base64Url(signature)}, k={PublicKey}";
            _cache[audience] = (value, DateTime.UtcNow.AddHours(6));
            return value;
        }
    }
}

/// <summary>
/// Decides who gets a push for a new message and sends them in the background (a slow push
/// service never holds up the chat).
/// </summary>
public sealed partial class ChatPush(
    IServiceScopeFactory scopes, IHttpClientFactory http, WebPushVapid vapid, ChatPresence presence,
    ServerSettings settings, ILogger<ChatPush> logger) : BackgroundService, IUserNotifier
{
    public const int MaxDevicesPerUser = 20;

    // Only these push services are ever contacted: an address from a user can't make Falcon
    // call anything else (e.g. machines in the home network).
    private static readonly string[] PushHosts =
        ["fcm.googleapis.com", "android.googleapis.com", "push.services.mozilla.com", "notify.windows.com", "push.apple.com"];

    public static bool IsPushService(string? endpoint) =>
        Uri.TryCreate(endpoint, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps && uri.IsDefaultPort &&
        PushHosts.Any(h => uri.Host.Equals(h, StringComparison.OrdinalIgnoreCase) ||
                           uri.Host.EndsWith("." + h, StringComparison.OrdinalIgnoreCase));

    private sealed record Job(int SubscriptionId, string Endpoint, string P256dh, string Auth, byte[] Payload, bool Urgent);

    private readonly Channel<Job> _queue = Channel.CreateBounded<Job>(new BoundedChannelOptions(1000)
    {
        FullMode = BoundedChannelFullMode.DropOldest,
    });

    // ---------- texts (the server does not know the page's dictionary: the few it needs) ----------

    private static readonly Dictionary<string, Dictionary<string, string>> Texts = new()
    {
        ["en"] = new() { ["new"] = "New message", ["mention"] = "mentioned you", ["open"] = "Open Falcon to read it",
            ["files"] = "[files: {0}]", ["main"] = "MAIN", ["private"] = "PRIVATE", ["test"] = "Test: notifications work" },
        ["ru"] = new() { ["new"] = "Новое сообщение", ["mention"] = "упомянул(а) вас", ["open"] = "Откройте Falcon, чтобы прочитать",
            ["files"] = "[файлов: {0}]", ["main"] = "ОБЩИЙ", ["private"] = "ПРИВАТНЫЙ", ["test"] = "Проверка: уведомления работают" },
    };

    private static string T(string? lang, string key) => (Texts.GetValueOrDefault(lang ?? "en") ?? Texts["en"])[key];

    [GeneratedRegex(@"(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.\-]+)")]
    private static partial Regex MentionRegex(); // the same rule as MENTION_RE in chat-session.js

    /// <summary>One line of a message for a notification: markers out, spoilers and code hidden.</summary>
    private static string Preview(ChatMessageEntity m, string? lang)
    {
        var text = Regex.Replace(m.Text, @"```[\s\S]*?(```|$)", "[code] ");
        text = Regex.Replace(text, @"\|\|[\s\S]+?(\|\||$)", "░░░");
        text = Regex.Replace(text, @"[*_~`]{1,2}", "");
        text = Regex.Replace(text, @"\s+", " ").Trim();
        if (m.Attachments.Count > 0) text = $"{text} {string.Format(T(lang, "files"), m.Attachments.Count)}".Trim();
        return text.Length > 160 ? text[..157] + "..." : text;
    }

    private static ChatPushPrefs ReadPrefs(string json)
    {
        try { return JsonSerializer.Deserialize<ChatPushPrefs>(json, JsonSerializerOptions.Web) ?? new(null, null, null); }
        catch (JsonException) { return new(null, null, null); }
    }

    // ---------- deciding ----------

    /// <summary>
    /// A new message: pushes go to everyone who sees the room - not the author, not people with
    /// "do not disturb", not people using Falcon right now (their open page notifies them) -
    /// on each device by its own room setting (all / only @me and replies / off).
    /// </summary>
    public async Task MessageAsync(FalconDbContext db, ChatMessageEntity message)
    {
        if (!settings.PushEnabled) return; // switched off by an admin (USERS -> SERVER)
        try
        {
            var room = await db.ChatRooms.FindAsync(message.RoomId);
            if (room is null) return;
            var readers = room.Open
                ? await ChatQueries.ChatUserIdsAsync(db)
                : (await db.ChatRoomMembers.Where(m => m.RoomId == room.Id).Select(m => m.UserId).ToListAsync()).ToHashSet();
            readers.Remove(message.UserId);
            readers.RemoveWhere(presence.SkipPush);
            if (readers.Count == 0) return;

            var subscriptions = await db.PushSubscriptions.Where(s => readers.Contains(s.UserId)).ToListAsync();
            if (subscriptions.Count == 0) return;
            var names = await db.Users.Where(u => readers.Contains(u.Id)).ToDictionaryAsync(u => u.Id, u => u.UserName ?? "");
            var mentioned = MentionRegex().Matches(message.Text)
                .Select(m => m.Groups[1].Value.TrimEnd('.', '-').ToUpperInvariant()).ToHashSet();

            foreach (var s in subscriptions)
            {
                var prefs = ReadPrefs(s.Prefs);
                var important = mentioned.Contains(names.GetValueOrDefault(s.UserId, "").ToUpperInvariant()) ||
                                message.ReplyTo?.UserId == s.UserId;
                var level = prefs.Rooms?.GetValueOrDefault(room.Id.ToString()) ?? "all";
                if (level == "off" || (level == "mentions" && !important)) continue;

                var roomName = room.Open ? T(prefs.Lang, room.Name == "private" ? "private" : "main") : room.Name;
                var (title, body) = prefs.Preview switch
                {
                    "none" => (T(prefs.Lang, "new"), T(prefs.Lang, "open")),
                    "sender" => ($"{message.UserName} · {roomName}", T(prefs.Lang, important ? "mention" : "new")),
                    _ => ($"{message.UserName} · {roomName}", Preview(message, prefs.Lang) is { Length: > 0 } p ? p : T(prefs.Lang, "new")),
                };
                Queue(s, new { title, body, room = room.Id, tag = $"falcon-room-{room.Id}" }, important);
            }
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Chat push for message {Id} failed", message.Id);
        }
    }

    private void Queue(PushSubscription s, object notification, bool urgent) =>
        _queue.Writer.TryWrite(new Job(s.Id, s.Endpoint, s.P256dh, s.Auth, JsonSerializer.SerializeToUtf8Bytes(notification, JsonSerializerOptions.Web), urgent));

    /// <summary>"Check" in the settings: one notification to this device, now; returns the push service's answer.</summary>
    public async Task<int> TestAsync(PushSubscription s)
    {
        var prefs = ReadPrefs(s.Prefs);
        var payload = JsonSerializer.SerializeToUtf8Bytes(
            new { title = "FALCON", body = T(prefs.Lang, "test"), room = 0, tag = "falcon-test" }, JsonSerializerOptions.Web);
        return (int)await SendAsync(new Job(s.Id, s.Endpoint, s.P256dh, s.Auth, payload, true), CancellationToken.None);
    }

    /// <summary>A notification that is not a chat message (CHARGER: "charged"), to one user's devices.</summary>
    public async Task NotifyAsync(string userId, Func<string, (string Title, string Body)> text, string section, string tag)
    {
        if (!settings.PushEnabled) return;
        try
        {
            using var scope = scopes.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<FalconDbContext>();
            foreach (var s in await db.PushSubscriptions.Where(s => s.UserId == userId).ToListAsync())
            {
                var (title, body) = text(ReadPrefs(s.Prefs).Lang ?? "en");
                Queue(s, new { title, body, section, tag }, urgent: true);
            }
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Notification {Tag} failed", tag);
        }
    }

    // ---------- sending ----------

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await foreach (var job in _queue.Reader.ReadAllAsync(stoppingToken))
                await SendAsync(job, stoppingToken);
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }

    private async Task<HttpStatusCode> SendAsync(Job job, CancellationToken ct)
    {
        // Still queued when an admin switched push off: dropped, not sent.
        if (!settings.PushEnabled) return 0;
        HttpStatusCode status;
        try
        {
            var endpoint = new Uri(job.Endpoint);
            var body = WebPushCrypto.Encrypt(job.Payload, WebPushCrypto.FromBase64Url(job.P256dh), WebPushCrypto.FromBase64Url(job.Auth));
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint) { Content = new ByteArrayContent(body) };
            request.Content.Headers.ContentType = new("application/octet-stream");
            request.Content.Headers.ContentEncoding.Add("aes128gcm");
            request.Headers.TryAddWithoutValidation("Authorization", vapid.Authorization(endpoint));
            request.Headers.TryAddWithoutValidation("TTL", (6 * 3600).ToString()); // undelivered for 6 h: drop it
            request.Headers.TryAddWithoutValidation("Urgency", job.Urgent ? "high" : "normal");
            using var response = await http.CreateClient(nameof(ChatPush)).SendAsync(request, ct);
            status = response.StatusCode;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Push to {Host} failed", SafeHost(job.Endpoint));
            return 0;
        }

        try
        {
            using var scope = scopes.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<FalconDbContext>();
            if (status is HttpStatusCode.NotFound or HttpStatusCode.Gone)
            {
                // The device unsubscribed or the app was removed: forget it.
                await db.PushSubscriptions.Where(s => s.Id == job.SubscriptionId).ExecuteDeleteAsync(ct);
                logger.LogInformation("Push subscription {Id} is gone ({Status}): removed", job.SubscriptionId, (int)status);
            }
            else if ((int)status is >= 200 and < 300)
            {
                await db.PushSubscriptions.Where(s => s.Id == job.SubscriptionId)
                    .ExecuteUpdateAsync(s => s.SetProperty(x => x.LastSentUtc, DateTime.UtcNow), ct);
            }
            else
            {
                logger.LogWarning("Push to {Host} answered {Status}", SafeHost(job.Endpoint), (int)status);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "Saving the push result failed");
        }
        return status;
    }

    private static string SafeHost(string endpoint) => Uri.TryCreate(endpoint, UriKind.Absolute, out var u) ? u.Host : "?";
}
