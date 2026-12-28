using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.DataProtection;

namespace Falcon.Modules.Guest;

/// <summary>
/// "Proof of work" for a browser that writes to the guest chat for the first time: find a number so
/// that SHA-256("seed:number") starts with a given count of zero bits (js/guest-work.js). A person
/// waits a moment once; whoever wants thousands of identities pays for each, and more the faster
/// they come. No captcha, nothing from other companies.
/// </summary>
public sealed class GuestWork(IDataProtectionProvider dataProtection)
{
    public sealed record Task(string Token, string Seed, int Bits);

    private const int EasyBits = 15, HardBits = 19; // about 30 thousand ... 500 thousand tries
    private const int MaxPerMinute = 300;
    private static readonly TimeSpan ValidFor = TimeSpan.FromMinutes(5);

    private readonly IDataProtector _protector = dataProtection.CreateProtector("Falcon.GuestWork.v1");
    private readonly Lock _lock = new();
    private readonly Dictionary<string, DateTimeOffset> _used = []; // seed -> when it was solved

    public Task Create()
    {
        int recent;
        lock (_lock)
            recent = Recent(DateTimeOffset.UtcNow);
        var bits = Math.Min(HardBits, EasyBits + (int)Math.Log2(1 + recent / 5.0));
        var seed = RandomNumberGenerator.GetHexString(16, lowercase: true);
        return new Task(_protector.Protect($"{seed}|{bits}|{DateTimeOffset.UtcNow.ToUnixTimeSeconds()}"), seed, bits);
    }

    /// <summary>A right answer to a task of ours, not too old, and each task only once.</summary>
    public bool Accept(string? token, long answer)
    {
        if (string.IsNullOrEmpty(token) || token.Length > 1024)
            return false;
        string[] parts;
        try { parts = _protector.Unprotect(token).Split('|'); }
        catch (CryptographicException) { return false; }

        var now = DateTimeOffset.UtcNow;
        if (now - DateTimeOffset.FromUnixTimeSeconds(long.Parse(parts[2])) > ValidFor)
            return false;
        var hash = SHA256.HashData(Encoding.ASCII.GetBytes($"{parts[0]}:{answer}"));
        if (BinaryPrimitives.ReadUInt32BigEndian(hash) >> (32 - int.Parse(parts[1])) != 0)
            return false;

        lock (_lock)
        {
            foreach (var old in _used.Where(u => now - u.Value > ValidFor).Select(u => u.Key).ToList())
                _used.Remove(old);
            return Recent(now) < MaxPerMinute && _used.TryAdd(parts[0], now);
        }
    }

    private int Recent(DateTimeOffset now) => _used.Values.Count(t => now - t < TimeSpan.FromMinutes(1));
}
