namespace Falcon.Modules.Charger;

/// <summary>
/// Demo data source (Charger:Mode = "Demo"), for development where there is no charger: a laptop
/// on C1, a phone on C2 that fills up in a few minutes, earbuds on A1. The switches and timers
/// work as on the real one.
/// </summary>
public sealed class ChargerDemoService(ChargerFeed feed, ILogger<ChargerDemoService> logger) : BackgroundService, IChargerLink
{
    private sealed class Port { public bool On = true; public int Timer; public DateTimeOffset? Ends; public DateTimeOffset Since = DateTimeOffset.UtcNow;
        public AnkerTime TurnOn = new(false, 720, 0); public AnkerTime TurnOff = new(false, 720, 0); public bool Priority; }

    private AnkerOptions _options = new(1, 60, 1, 0, 1, 0, 0, 1, new AnkerHours(8 * 60, 23 * 60, 127), null);

    private readonly Lock _lock = new();
    private readonly Dictionary<string, Port> _ports = AnkerSession.Switchable.ToDictionary(p => p, _ => new Port());

    public void ConnectNow() { }

    public bool SetPort(string port, bool on)
    {
        lock (_lock)
        {
            var p = _ports[port];
            if (on && !p.On) p.Since = DateTimeOffset.UtcNow; // charging starts anew
            p.On = on;
            if (!on) p.Ends = null;
        }
        SendSettings();
        return true;
    }

    public bool SetTimer(string port, int seconds)
    {
        lock (_lock)
        {
            _ports[port].Timer = seconds;
            _ports[port].Ends = seconds > 0 ? DateTimeOffset.UtcNow.AddSeconds(seconds) : null;
        }
        SendSettings();
        return true;
    }

    public bool SetSchedule(string port, AnkerTime turnOn, AnkerTime turnOff)
    {
        lock (_lock) (_ports[port].TurnOn, _ports[port].TurnOff) = (turnOn, turnOff);
        SendSettings();
        return true;
    }

    public bool SetPriority(IReadOnlyList<string> ports)
    {
        lock (_lock)
        {
            foreach (var (name, p) in _ports) p.Priority = ports.Contains(name);
            _options = _options with { Mode = 2 };
        }
        SendSettings();
        return true;
    }

    public bool SetOption(string name, int value)
    {
        lock (_lock)
            _options = name switch
            {
                "mode" => _options with { Mode = value },
                "brightness" => _options with { Brightness = value },
                "timeout" => _options with { Timeout = value },
                "clock" => _options with { Clock = value },
                "clock24" => _options with { Clock24 = value },
                "knob" => _options with { Knob = value },
                "compatibility" => _options with { Compatibility = value },
                _ => _options with { Identify = value },
            };
        SendSettings();
        return true;
    }

    public bool SetScreenHours(AnkerHours hours)
    {
        lock (_lock) _options = _options with { Hours = hours };
        SendSettings();
        return true;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("CHARGER: demo mode, readings are made up");
        feed.Status("connecting", device: "DEMO");
        SendSettings();
        feed.Devices([new AnkerDevice(0x17EF, 0x1234), new AnkerDevice(0x04E8, 0), null, null]);
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(2));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken)) Tick();
        }
        catch (OperationCanceledException) { /* shutdown */ }
        feed.Finish();
    }

    private void Tick()
    {
        var now = DateTimeOffset.UtcNow;
        var expired = false;
        AnkerPort Reading(string name, double volts, double watts)
        {
            var on = _ports[name.StartsWith('A') ? "A" : name].On && volts > 0;
            return new AnkerPort(name, on ? 1 : 0, on ? volts : 0, on ? Math.Round(watts / volts, 3) : 0, on ? Math.Round(watts, 2) : 0);
        }
        List<AnkerPort> ports;
        lock (_lock)
        {
            foreach (var p in _ports.Values.Where(p => p.Ends <= now)) { p.On = false; p.Ends = null; expired = true; }
            var noise = 0.98 + Random.Shared.NextDouble() * 0.04;
            // The phone: 25 W, after 3 minutes next to nothing.
            var phone = (now - _ports["C2"].Since).TotalMinutes < 3 ? 25 * noise : 0.6;
            ports = [Reading("C1", 20, 62 * noise), Reading("C2", 9, phone), Reading("C3", 0, 0), Reading("C4", 0, 0),
                Reading("A1", 5, 1.2 * noise), Reading("A2", 0, 0)];
        }
        if (expired) SendSettings();
        feed.Ports(ports, this);
    }

    private void SendSettings()
    {
        var now = DateTimeOffset.UtcNow;
        List<AnkerSwitch> switches;
        lock (_lock)
            switches = [.. _ports.Select(p => new AnkerSwitch(p.Key, p.Value.On, p.Value.Ends is not null, p.Value.Timer,
                p.Value.Ends is { } ends ? (int)(ends - now).TotalSeconds : 0,
                p.Value.TurnOn, p.Value.TurnOff, p.Value.Priority))];
        feed.Settings(new AnkerSettings(switches, 0, "2.1.1.6", _options));
    }
}
