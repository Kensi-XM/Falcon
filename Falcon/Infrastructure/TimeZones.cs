using System.Text.RegularExpressions;

namespace Falcon.Infrastructure;

/// <summary>
/// Time zones by IANA name ("America/Toronto"), the way browsers know them. Each user has one
/// (FalconUser.TimeZone); whoever has chosen none gets the zone of this machine.
/// </summary>
public static partial class TimeZones
{
    // Linux has these names in /usr/share/zoneinfo. On Windows .NET needs ICU for them, which
    // InvariantGlobalization leaves out: then a name is only checked for its form, the browser uses it.
    private static readonly bool NamesKnown = TimeZoneInfo.TryFindSystemTimeZoneById("Europe/London", out _);

    /// <summary>The zone of this machine; null = its name is not known, the page then takes the browser's.</summary>
    public static string? Server { get; } =
        TimeZoneInfo.Local.HasIanaId && TimeZoneInfo.Local.Id != "Local" ? TimeZoneInfo.Local.Id
        : TimeZoneInfo.TryConvertWindowsIdToIanaId(TimeZoneInfo.Local.Id, out var iana) ? iana
        : null;

    [GeneratedRegex("^[A-Za-z][A-Za-z0-9_+/-]{0,63}$")]
    private static partial Regex NameRegex();

    public static bool Exists(string id) =>
        NameRegex().IsMatch(id) && (!NamesKnown || TimeZoneInfo.TryFindSystemTimeZoneById(id, out _));

    /// <summary>The zone with that name; missing or unknown: this machine's.</summary>
    public static TimeZoneInfo Find(string? id) =>
        !string.IsNullOrEmpty(id) && TimeZoneInfo.TryFindSystemTimeZoneById(id, out var zone) ? zone : TimeZoneInfo.Local;

    /// <summary>When that day begins there. Where the clocks skip midnight, it begins after the gap.</summary>
    public static DateTime StartOfDayUtc(DateOnly day, TimeZoneInfo zone)
    {
        var local = day.ToDateTime(TimeOnly.MinValue);
        while (zone.IsInvalidTime(local)) local = local.AddMinutes(15);
        return TimeZoneInfo.ConvertTimeToUtc(local, zone);
    }
}
