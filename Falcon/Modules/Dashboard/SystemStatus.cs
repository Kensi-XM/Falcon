using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;

namespace Falcon.Modules.Dashboard;

/// <summary>Snapshot of the server state for the RESOURCE_MONITOR panel.</summary>
public sealed record SystemStatus(
    string Host,
    string Os,
    string Architecture,
    string Runtime,
    int CpuCount,
    double? CpuTemperatureC,
    double[]? LoadAverage,
    long? MemoryTotalBytes,
    long? MemoryAvailableBytes,
    long ProcessMemoryBytes,
    long SystemUptimeSeconds,
    long AppUptimeSeconds)
{
    private static readonly DateTime StartedUtc = Process.GetCurrentProcess().StartTime.ToUniversalTime();

    public static SystemStatus Read()
    {
        var (memTotal, memAvailable) = ReadMemInfo();

        return new SystemStatus(
            Host: Environment.MachineName,
            Os: RuntimeInformation.OSDescription,
            Architecture: RuntimeInformation.OSArchitecture.ToString(),
            Runtime: RuntimeInformation.FrameworkDescription,
            CpuCount: Environment.ProcessorCount,
            CpuTemperatureC: ReadCpuTemperature(),
            LoadAverage: ReadLoadAverage(),
            MemoryTotalBytes: memTotal ?? GC.GetGCMemoryInfo().TotalAvailableMemoryBytes,
            MemoryAvailableBytes: memAvailable,
            ProcessMemoryBytes: Environment.WorkingSet,
            SystemUptimeSeconds: Environment.TickCount64 / 1000,
            AppUptimeSeconds: (long)(DateTime.UtcNow - StartedUtc).TotalSeconds);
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
        return raw.Split(' ').Take(3)
            .Select(s => double.Parse(s, CultureInfo.InvariantCulture))
            .ToArray();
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

    private static string? TryRead(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
    }
}
