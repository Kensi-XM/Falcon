using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;

namespace Falcon.Infrastructure.Auth;

/// <summary>
/// Brute-force protection that a stranger can't turn against the real user ("device cookies", OWASP).
///
/// The problem: over Tor every visitor comes from 127.0.0.1, so "lock the account after 5 wrong
/// passwords" or "10 attempts per minute per IP" let anyone who knows the onion address keep the
/// owner locked out forever.
///
/// The fix: after a successful login the browser gets a signed "known device" cookie.
/// Failed attempts are counted separately
///   - per user + this known device (only that browser is slowed down), and
///   - per user for all unknown devices together (where an attacker is).
/// So an attacker can lock only the "unknown devices" door; a browser that logged in before
/// still gets in. The login rate limit uses the same idea (see Program.cs).
/// </summary>
public sealed class LoginGuard(IDataProtectionProvider dataProtection)
{
    public const int MaxFailures = 5;
    public static readonly TimeSpan LockTime = TimeSpan.FromMinutes(15);

    private const string CookieName = "falcon.device";
    private const int MaxTracked = 10_000; // memory cap against floods of random user names

    private readonly IDataProtector _protector = dataProtection.CreateProtector("Falcon.DeviceCookie.v1");
    private readonly ConcurrentDictionary<string, Bucket> _buckets = new();

    private sealed class Bucket
    {
        public int Failures;
        public DateTimeOffset FirstFailure;
        public DateTimeOffset? LockedUntil;
    }

    /// <summary>True while this user is locked for the kind of device the request comes from.</summary>
    public bool IsLocked(HttpRequest request, string userName)
    {
        if (!_buckets.TryGetValue(Key(request, userName), out var b))
            return false;
        lock (b)
            return b.LockedUntil > DateTimeOffset.UtcNow;
    }

    public void Failed(HttpRequest request, string userName)
    {
        if (_buckets.Count > MaxTracked)
            Prune();

        var now = DateTimeOffset.UtcNow;
        var b = _buckets.GetOrAdd(Key(request, userName), _ => new Bucket { FirstFailure = now });
        lock (b)
        {
            if (now - b.FirstFailure > LockTime) // old failures no longer count
            {
                b.Failures = 0;
                b.FirstFailure = now;
            }
            if (++b.Failures >= MaxFailures)
            {
                b.LockedUntil = now + LockTime;
                b.Failures = 0;
                b.FirstFailure = now;
            }
        }
    }

    /// <summary>Clears the counter and marks this browser as a known device of the user (for a year).</summary>
    public void Succeeded(HttpContext http, string userName)
    {
        _buckets.TryRemove(Key(http.Request, userName), out _);
        var value = _protector.Protect($"{Normalize(userName)}|{RandomNumberGenerator.GetHexString(16)}");
        http.Response.Cookies.Append(CookieName, value, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = http.Request.IsHttps,
            Expires = DateTimeOffset.UtcNow.AddYears(1),
        });
    }

    /// <summary>Rate-limit partition: a known device gets its own, otherwise the IP address.</summary>
    public string RateLimitKey(HttpContext http) =>
        DeviceId(http.Request) is { } device
            ? "device:" + device.Id
            : "ip:" + (http.Connection.RemoteIpAddress?.ToString() ?? "unknown");

    private string Key(HttpRequest request, string userName)
    {
        var user = Normalize(userName);
        return DeviceId(request) is { } device && device.User == user
            ? $"{user}|device:{device.Id}"
            : $"{user}|unknown";
    }

    private (string User, string Id)? DeviceId(HttpRequest request)
    {
        if (!request.Cookies.TryGetValue(CookieName, out var cookie) || string.IsNullOrEmpty(cookie))
            return null;
        try
        {
            var parts = _protector.Unprotect(cookie).Split('|');
            if (parts.Length != 2)
                return null;
            var id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(cookie)))[..16];
            return (parts[0], id);
        }
        catch (CryptographicException)
        {
            return null; // forged or from old keys
        }
    }

    private static string Normalize(string userName) => userName.Trim().ToUpperInvariant();

    private void Prune()
    {
        var now = DateTimeOffset.UtcNow;
        foreach (var (key, b) in _buckets)
        {
            lock (b)
            {
                if (!(b.LockedUntil > now) && now - b.FirstFailure > LockTime)
                    _buckets.TryRemove(key, out _);
            }
        }
    }
}
