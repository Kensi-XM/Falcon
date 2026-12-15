namespace Falcon.Infrastructure;

/// <summary>
/// Sends one user a system notification on every device where they switched those on (⚙ in CHAT).
/// Provided by the CHAT module (Web Push); with CHAT or push switched off nothing is sent.
/// </summary>
public interface IUserNotifier
{
    /// <param name="text">Title and body in the device's language ("en", "ru").</param>
    /// <param name="section">The section a click opens, e.g. "charger".</param>
    /// <param name="tag">A newer notification with the same tag replaces the older one.</param>
    Task NotifyAsync(string userId, Func<string, (string Title, string Body)> text, string section, string tag);
}
