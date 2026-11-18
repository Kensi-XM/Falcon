using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;

namespace Falcon.Modules.Dashboard;

/// <summary>
/// Snapshot of the server state for the RESOURCE_MONITOR panel. Values a system cannot tell
/// are null (the page leaves those rows out): temperature and load average exist on Linux only.
/// </summary>
public sealed record SystemStatus(
    string Host,
    string Os,
    string Architecture,
    string Runtime,
    int CpuCount,
    double? CpuUsagePercent,     // all cores together, over the last seconds (0..100)
    double? CpuTemperatureC,
    double[]? LoadAverage,       // Linux: tasks running or waiting, averaged over 1 / 5 / 15 min
    long? MemoryTotalBytes,
    long? MemoryAvailableBytes,
    long ProcessMemoryBytes,
    long? DiskTotalBytes,        // the disk that holds the uploaded files
    long? DiskFreeBytes,
    long SystemUptimeSeconds,
    long AppUptimeSeconds)
{
    private static readonly DateTime StartedUtc = Process.GetCurrentProcess().StartTime.ToUniversalTime();

    public static SystemStatus Read(string storagePath)
    {
        var (memTotal, memAvailable) = ReadMemInfo();
        var (diskTotal, diskFree) = ReadDisk(storagePath);

        return new SystemStatus(
            Host: Environment.MachineName,
            Os: RuntimeInformation.OSDescription,
            Architecture: RuntimeInformation.OSArchitecture.ToString(),
            Runtime: RuntimeInformation.FrameworkDescription,
            CpuCount: Environment.ProcessorCount,
            CpuUsagePercent: CpuUsage.Read(),
            CpuTemperatureC: ReadCpuTemperature(),
            LoadAverage: ReadLoadAverage(),
            MemoryTotalBytes: memTotal ?? GC.GetGCMemoryInfo().TotalAvailableMemoryBytes,
            MemoryAvailableBytes: memAvailable,
            ProcessMemoryBytes: Environment.WorkingSet,
            DiskTotalBytes: diskTotal,
            DiskFreeBytes: diskFree,
            SystemUptimeSeconds: Environment.TickCount64 / 1000,
            AppUptimeSeconds: (long)(DateTime.UtcNow - StartedUtc).TotalSeconds);
    }

    private static (long? total, long? free) ReadDisk(string path)
    {
        try
        {
            var drive = new DriveInfo(path);
            return (drive.TotalSize, drive.AvailableFreeSpace);
        }
        catch (Exception ex) when (ex is IOException or ArgumentException or UnauthorizedAccessException)
        {
            return (null, null);
        }
    }

    // Below: reading Linux /proc and /sys files. They don't exist on Windows, so values are null there.

    private static double? ReadCpuTemperature()
    {
        var raw = TryRead("/sys/class/thermal/thermal_zone0/temp");
        return double.TryParse(raw, CultureInfo.InvariantCulture, out var milli) ? Math.Round(milli / 1000, 1) : null;
    }

    private static double[]? ReadLoadAverage()
    {
        var raw = TryRead("/proc/loadavg");
        if (raw is null) return null;
        var parts = raw.Split(' ').Take(3).ToArray();
        return parts.Length == 3 && parts.All(p => double.TryParse(p, CultureInfo.InvariantCulture, out _))
            ? parts.Select(p => double.Parse(p, CultureInfo.InvariantCulture)).ToArray()
            : null;
    }

    private static (long? total, long? available) ReadMemInfo()
    {
        var raw = TryRead("/proc/meminfo");
        if (raw is null) return (null, null);

        long? Value(string key)
        {
            var line = raw.Split('\n').FirstOrDefault(l => l.StartsWith(key + ":"));
            var number = line?.Split(' ', StringSplitOptions.RemoveEmptyEntries).ElementAtOrDefault(1);
            return long.TryParse(number, out var kb) ? kb * 1024 : null;
        }

        return (Value("MemTotal"), Value("MemAvailable"));
    }

    internal static string? TryRead(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }
}

/// <summary>
/// CPU usage = the share of time the cores were busy between two readings of the system's
/// counters (Linux /proc/stat, Windows GetSystemTimes). Readings closer than a second apart
/// reuse the last result: several open dashboards don't make it jumpy.
/// </summary>
internal static class CpuUsage
{
    private static readonly Lock Gate = new();
    private static (long Busy, long Total)? _last;
    private static long _lastTicks;
    private static double? _lastPercent;

    public static double? Read()
    {
        lock (Gate)
        {
            var now = Environment.TickCount64;
            if (_last is not null && now - _lastTicks < 1000) return _lastPercent;
            var sample = Sample();
            if (sample is null) return null;
            if (_last is { } prev && sample.Value.Total > prev.Total)
                _lastPercent = Math.Round(100.0 * (sample.Value.Busy - prev.Busy) / (sample.Value.Total - prev.Total), 1);
            _last = sample;
            _lastTicks = now;
            return _lastPercent; // the very first call has nothing to compare with: null ("...")
        }
    }

    private static (long Busy, long Total)? Sample()
    {
        if (OperatingSystem.IsWindows())
        {
            // Kernel time already includes idle time.
            if (!GetSystemTimes(out var idle, out var kernel, out var user)) return null;
            return (kernel + user - idle, kernel + user);
        }

        // "cpu  user nice system idle iowait irq softirq steal ..." - idle and iowait are not busy.
        var line = SystemStatus.TryRead("/proc/stat")?.Split('\n').FirstOrDefault(l => l.StartsWith("cpu "));
        if (line is null) return null;
        var v = line.Split(' ', StringSplitOptions.RemoveEmptyEntries).Skip(1).Take(8)
            .Select(s => long.TryParse(s, out var n) ? n : 0).ToArray();
        if (v.Length < 5) return null;
        var total = v.Sum();
        var idleAll = v[3] + v[4];
        return (total - idleAll, total);
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out long idleTime, out long kernelTime, out long userTime);
}
