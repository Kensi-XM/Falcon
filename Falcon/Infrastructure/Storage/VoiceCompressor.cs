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
/// a size limit and a time limit, and runs inside the service's own sandbox.
/// </summary>
public sealed class VoiceCompressor
{
    public static readonly int[] Bitrates = [16, 24, 32, 48];
    private const long MaxInputBytes = 100L * 1024 * 1024;
    private static readonly TimeSpan Timeout = TimeSpan.FromMinutes(2);

    private readonly string _ffmpeg;
    private readonly ILogger<VoiceCompressor> _logger;
    private readonly Lazy<bool> _available;

    public VoiceCompressor(IConfiguration configuration, ILogger<VoiceCompressor> logger)
    {
        _ffmpeg = configuration["Falcon:Voice:Ffmpeg"] is { Length: > 0 } path ? path : "ffmpeg";
        _logger = logger;
        _available = new Lazy<bool>(Probe);
    }

    /// <summary>ffmpeg is there and has the Opus encoder.</summary>
    public bool Available => _available.Value;

    private bool Probe()
    {
        try
        {
            var (code, output) = Run(["-hide_banner", "-encoders"], TimeSpan.FromSeconds(10));
            var ok = code == 0 && output.Contains("libopus");
            _logger.LogInformation(ok ? "Voice compression: ffmpeg with Opus found" : "Voice compression off: ffmpeg has no libopus");
            return ok;
        }
        catch (Exception ex)
        {
            _logger.LogInformation("Voice compression off: ffmpeg not found ({Message})", ex.Message);
            return false;
        }
    }

    /// <summary>
    /// Re-encodes a finished voice upload in place (Opus in Ogg, ".oga"). Keeps the original when
    /// anything goes wrong or the result would not be smaller. Returns true when it changed.
    /// </summary>
    public async Task<bool> CompressAsync(FileEntry entry, FileStorage storage, int kbps)
    {
        if (!Available || !Bitrates.Contains(kbps) || entry.Size > MaxInputBytes) return false;
        var input = storage.PathFor(entry.Id);
        var output = input + ".voice.tmp";
        try
        {
            var (code, errors) = await Task.Run(() => Run(
            [
                "-nostdin", "-hide_banner", "-loglevel", "error",
                "-protocol_whitelist", "file",          // a local file only - no network
                "-i", input,
                "-vn", "-sn", "-dn", "-map_metadata", "-1", // sound only, no tags
                "-ac", "1",                             // mono: speech
                "-c:a", "libopus", "-b:a", $"{kbps}k", "-application", "voip",
                "-f", "ogg", "-y", output,
            ], Timeout));
            var info = new FileInfo(output);
            if (code != 0 || !info.Exists || info.Length == 0 || info.Length >= entry.Size)
            {
                if (code != 0) _logger.LogWarning("Voice compression of {File} failed: {Errors}", entry.FileName, errors.Trim());
                return false;
            }

            File.Move(output, input, overwrite: true);
            _logger.LogInformation("Voice {File}: {Before} -> {After} bytes", entry.FileName, entry.Size, info.Length);
            entry.Size = info.Length;
            entry.FileName = Path.ChangeExtension(entry.FileName, ".oga");
            entry.ContentType = "audio/ogg";
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Voice compression of {File} failed", entry.FileName);
            return false;
        }
        finally
        {
            try { File.Delete(output); } catch (IOException) { /* gone already */ }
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
