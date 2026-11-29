using System.Diagnostics;
using Falcon.Data;

namespace Falcon.Infrastructure.Storage;

/// <summary>
/// Makes voice messages small on the server: re-encodes them to Opus (mono, 16-48 kbit/s) with
/// ffmpeg. Needed for browsers that cannot record themselves - Tor Browser switches the
/// microphone off, so a voice message comes from the phone's recorder app, usually as M4A at
/// ~128 kbit/s: 4-8 times bigger than what a browser records.
///
/// Optional: without ffmpeg (Falcon:Voice:Ffmpeg, default "ffmpeg" from PATH) files stay as
/// they are. ffmpeg reads untrusted files, so it gets only a local path (no network protocols),
/// audio containers only, a size limit and a time limit, and runs inside the service's own
/// sandbox. ffmpeg installed while Falcon runs is found within a minute (see Available).
/// </summary>
public sealed class VoiceCompressor
{
    public static readonly int[] Bitrates = [16, 24, 32, 48];

    // The upload's "complete" request waits for the result, and Cloudflare drops a request after
    // 100 s. A 2 GB board (4 cores) needs ~3.5 s per minute of speech, so: one file at a time,
    // at most 15 s in the queue plus 75 s of work - about 20 minutes of a 128 kbit/s recording
    // (40 MB covers that). Longer or queued too long: the file is kept as it is.
    private const long MaxInputBytes = 40L * 1024 * 1024;
    private static readonly TimeSpan QueueWait = TimeSpan.FromSeconds(15);
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(75);
    private readonly SemaphoreSlim _oneAtATime = new(1, 1);

    // Containers a recorder app or a browser produces. Anything else (HLS / concat playlists,
    // which could make ffmpeg read other local files, image formats...) is refused.
    private const string InputFormats = "mov,mp4,ogg,matroska,mp3,wav,aac,flac,amr";

    private readonly string _ffmpeg;
    private readonly ILogger<VoiceCompressor> _logger;
    private readonly object _probeLock = new();
    private bool? _available;          // null = not looked yet
    private DateTime _probedUtc;
    private static readonly TimeSpan ProbeAgain = TimeSpan.FromMinutes(1);

    public VoiceCompressor(IConfiguration configuration, ILogger<VoiceCompressor> logger)
    {
        _ffmpeg = configuration["Falcon:Voice:Ffmpeg"] is { Length: > 0 } path ? path : "ffmpeg";
        _logger = logger;
    }

    /// <summary>
    /// ffmpeg is there and has the Opus encoder. Found = remembered; not found = looked for again
    /// a minute later, so ffmpeg installed while Falcon runs is picked up without a restart (and
    /// one that disappears later only makes compression fail softly: files stay as they are).
    /// </summary>
    public bool Available
    {
        get
        {
            lock (_probeLock)
            {
                if (_available is true || (_available is false && DateTime.UtcNow - _probedUtc < ProbeAgain))
                    return _available.Value;
                var wasOff = _available is false;
                _available = Probe(logMissing: !wasOff); // "not found" is logged once, not every minute
                _probedUtc = DateTime.UtcNow;
                return _available.Value;
            }
        }
    }

    private bool Probe(bool logMissing)
    {
        try
        {
            var (code, output) = Run(["-hide_banner", "-encoders"], TimeSpan.FromSeconds(10));
            var ok = code == 0 && output.Contains("libopus");
            if (ok) _logger.LogInformation("Voice compression: ffmpeg with Opus found");
            else if (logMissing) _logger.LogInformation("Voice compression off: ffmpeg has no libopus");
            return ok;
        }
        catch (Exception ex)
        {
            if (logMissing) _logger.LogInformation("Voice compression off: ffmpeg not found ({Message})", ex.Message);
            return false;
        }
    }

    /// <summary>
    /// Re-encodes a finished voice upload in place (Opus in Ogg, ".oga"). Keeps the original when
    /// anything goes wrong or the result would not be smaller. Returns true when it changed.
    /// </summary>
    public async Task<bool> CompressAsync(FileEntry entry, FileStorage storage, int kbps)
    {
        if (entry.Size > MaxInputBytes) return false;
        var input = storage.PathFor(entry.Id);
        var output = input + ".voice.tmp";
        try
        {
            if (!await ToOggAsync(input, output, kbps, entry.FileName)) return false;
            var info = new FileInfo(output);
            if (info.Length >= entry.Size) return false;

            File.Move(output, input, overwrite: true);
            _logger.LogInformation("Voice {File}: {Before} -> {After} bytes", entry.FileName, entry.Size, info.Length);
            entry.Size = info.Length;
            entry.FileName = Path.ChangeExtension(entry.FileName, ".oga");
            entry.ContentType = "audio/ogg";
            return true;
        }
        finally
        {
            try { File.Delete(output); } catch (IOException) { /* gone already */ }
        }
    }

    /// <summary>
    /// Re-encodes a recording file to Opus in Ogg (mono, kbps) - the voice format every Matrix app
    /// plays. False when ffmpeg is missing, busy for too long, or fails; the caller keeps the original.
    /// </summary>
    public async Task<bool> ToOggAsync(string input, string output, int kbps, string what)
    {
        if (!Available || !Bitrates.Contains(kbps) || new FileInfo(input).Length > MaxInputBytes) return false;
        if (!await _oneAtATime.WaitAsync(QueueWait))
        {
            _logger.LogInformation("Voice {File} kept as it is: other voice messages are being compressed", what);
            return false;
        }
        try
        {
            var (code, errors) = await Task.Run(() => Run(
            [
                "-nostdin", "-hide_banner", "-loglevel", "error",
                "-protocol_whitelist", "file",          // a local file only - no network
                "-format_whitelist", InputFormats,      // audio containers only - no playlists
                "-i", input,
                "-vn", "-sn", "-dn", "-map_metadata", "-1", // sound only, no tags
                "-ac", "1",                             // mono: speech
                "-c:a", "libopus", "-b:a", $"{kbps}k", "-application", "voip",
                "-f", "ogg", "-y", output,
            ], Timeout));
            var info = new FileInfo(output);
            if (code != 0 || !info.Exists || info.Length == 0)
            {
                if (code != 0) _logger.LogWarning("Voice compression of {File} failed: {Errors}", what, errors.Trim());
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Voice compression of {File} failed", what);
            return false;
        }
        finally
        {
            _oneAtATime.Release();
        }
    }

    /// <summary>Runs ffmpeg (no shell: arguments are passed as they are), killed after the time limit.</summary>
    private (int Code, string Output) Run(IEnumerable<string> args, TimeSpan limit)
    {
        var start = new ProcessStartInfo(_ffmpeg)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        foreach (var a in args) start.ArgumentList.Add(a);
        using var process = Process.Start(start) ?? throw new InvalidOperationException("ffmpeg did not start");
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(limit))
        {
            try { process.Kill(entireProcessTree: true); } catch { /* already ended */ }
            return (-1, "time limit");
        }
        return (process.ExitCode, stdout.Result + stderr.Result);
    }
}
