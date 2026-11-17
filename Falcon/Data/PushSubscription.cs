namespace Falcon.Data;

/// <summary>
/// One device (browser or installed app) that gets chat notifications by Web Push, also when
/// Falcon is closed there. Created when the user switches system notifications on
/// (notify.js); removed when switched off, or when the push service says the device is gone.
/// </summary>
public class PushSubscription
{
    public int Id { get; set; }
    public string UserId { get; set; } = "";

    /// <summary>The push service URL of this device (Google, Microsoft, Mozilla or Apple).</summary>
    public string Endpoint { get; set; } = "";

    /// <summary>The device's public key and auth secret (base64url): messages are encrypted for it.</summary>
    public string P256dh { get; set; } = "";
    public string Auth { get; set; } = "";

    /// <summary>The device's notification settings as JSON (ChatPushPrefs): rooms, preview, language.</summary>
    public string Prefs { get; set; } = "{}";

    public DateTime CreatedUtc { get; set; }
    public DateTime? LastSentUtc { get; set; }
}
