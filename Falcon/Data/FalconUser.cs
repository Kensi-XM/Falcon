using Microsoft.AspNetCore.Identity;

namespace Falcon.Data;

/// <summary>
/// Falcon user. IdentityUser already contains the login, password hash, lockout data, etc.
/// Only our own extra fields go here.
/// </summary>
public class FalconUser : IdentityUser
{
    /// <summary>Name shown in the UI and in the chat.</summary>
    public string? DisplayName { get; set; }

    public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

    /// <summary>UI theme id (e.g. "falcon", "amber"). Null = default theme.</summary>
    public string? Theme { get; set; }

    /// <summary>UI language ("en" or "ru"). Null = detect from the browser.</summary>
    public string? Language { get; set; }

    /// <summary>
    /// Time zone for every time shown to the user: an IANA name ("Europe/Kyiv") or "device" = whatever
    /// the browser says. Null = the zone of the Falcon machine. Kept here because Tor Browser hides the real one.
    /// </summary>
    public string? TimeZone { get; set; }

    /// <summary>
    /// Colour of the name in the chat: a palette id (AuthEndpoints.NickColors, e.g. "violet"),
    /// not a free colour, so every theme can show it readably. Null = the default colour.
    /// </summary>
    public string? NickColor { get; set; }

    /// <summary>Chat status set by hand: online / away / busy / invisible. Null = detected (ChatPresence).</summary>
    public string? PresenceMode { get; set; }

    /// <summary>When PresenceMode switches back to detected. Null = until changed.</summary>
    public DateTime? PresenceUntilUtc { get; set; }

    /// <summary>Last time the user had Falcon open (shown as "last seen").</summary>
    public DateTime? LastSeenUtc { get; set; }
}
