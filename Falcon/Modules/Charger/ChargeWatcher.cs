using System.Text.Json;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Storage;

namespace Falcon.Modules.Charger;

/// <summary>What to do when the device on a port is charged.</summary>
/// <param name="Mode">"none", "notify" or "off" (switch the port off and notify).</param>
/// <param name="Watts">Charged = the port gives less than this ...</param>
/// <param name="Minutes">... for this long.</param>
/// <param name="UserId">Who set it: gets the notification. Never sent to the page.</param>
public sealed record ChargeRule(string Mode, double Watts, int Minutes, string? UserId = null)
{
    public static readonly ChargeRule Default = new("none", 2, 5);
}

/// <summary>
/// Notices that a device is charged: it drew more than the rule's power for two minutes, then
/// less for the rule's minutes, and is still plugged in. Once per plugging in: topping up a full
/// battery overnight does not repeat it. The rules are kept in charger-settings.json.
/// </summary>
public sealed class ChargeWatcher
{
    private static readonly TimeSpan MinCharge = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan MaxStep = TimeSpan.FromSeconds(15); // readings further apart are a break

    private sealed class PortState
    {
        public TimeSpan Charging;
        public DateTimeOffset? LowSince;
        public DateTimeOffset Last;
        public bool Done;
    }

    private readonly string _file;
    private readonly ILogger<ChargeWatcher> _logger;
    private readonly Lock _lock = new();
    private readonly Dictionary<string, PortState> _ports = [];
    private Dictionary<string, ChargeRule> _rules = [];

    public ChargeWatcher(FalconPaths paths, ILogger<ChargeWatcher> logger)
    {
        _file = Path.Combine(paths.DataDirectory, "charger-settings.json");
        _logger = logger;
        try
        {
            if (File.Exists(_file))
                _rules = JsonSerializer.Deserialize<Dictionary<string, ChargeRule>>(File.ReadAllText(_file), JsonSerializerOptions.Web) ?? [];
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            logger.LogWarning("CHARGER: {File} could not be read ({Message}) - no rules", _file, ex.Message);
        }
    }

    /// <summary>The rules for the page, without who set them.</summary>
    public IReadOnlyDictionary<string, ChargeRule> Rules
    {
        get
        {
            lock (_lock)
                return AnkerSession.Switchable.ToDictionary(p => p, p => (_rules.GetValueOrDefault(p) ?? ChargeRule.Default) with { UserId = null });
        }
    }

    public void SetRule(string port, ChargeRule rule)
    {
        lock (_lock)
        {
            _rules = new(_rules) { [port] = rule };
            _ports.Remove(port); // a changed rule starts watching anew
            // Written to a temporary file first: a crash mid-write never leaves half a file.
            var temp = _file + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(_rules, JsonSerializerOptions.Web));
            File.Move(temp, _file, overwrite: true);
        }
    }

    /// <summary>A live reading; returns the ports whose device is charged now, with their rule.</summary>
    public List<(string Port, ChargeRule Rule)> Add(IReadOnlyList<AnkerPort> ports, DateTimeOffset now)
    {
        var charged = new List<(string, ChargeRule)>();
        lock (_lock)
        {
            foreach (var (name, rule) in _rules)
            {
                if (rule.Mode == "none") continue;
                var own = ports.Where(p => name == "A" ? p.Name.StartsWith('A') : p.Name == name).ToList();
                if (own.All(p => p.Status == 0)) { _ports.Remove(name); continue; } // unplugged or off: start over

                if (!_ports.TryGetValue(name, out var s)) _ports[name] = s = new PortState { Last = now };
                var step = now - s.Last;
                s.Last = now;
                if (s.Done) continue;
                if (step > MaxStep) { s.LowSince = null; step = TimeSpan.Zero; }

                if (own.Sum(p => p.Watts) >= rule.Watts)
                {
                    s.Charging += step;
                    s.LowSince = null;
                    continue;
                }
                s.LowSince ??= now;
                if (s.Charging < MinCharge || now - s.LowSince < TimeSpan.FromMinutes(rule.Minutes)) continue;
                s.Done = true;
                charged.Add((name, rule));
            }
        }
        return charged;
    }
}
