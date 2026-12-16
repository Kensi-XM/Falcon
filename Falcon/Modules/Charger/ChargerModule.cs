using System.Security.Claims;
using Falcon.Infrastructure.History;
using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Modules.Charger;

/// <summary>Settings from the "Charger" section of appsettings.json.</summary>
public sealed class ChargerOptions
{
    public const string Section = "Charger";

    /// <summary>"Ble" = the real charger over Bluetooth (Linux only); "Demo" = made-up readings.</summary>
    public string Mode { get; set; } = "Ble";

    /// <summary>Bluetooth address of the charger; empty = the first "A2345_xxxx" Bluetooth finds.</summary>
    public string DeviceMac { get; set; } = "";

    /// <summary>Bluetooth adapter name (see "bluetoothctl list"), usually hci0.</summary>
    public string Adapter { get; set; } = "hci0";

    /// <summary>Two-letter region the charger is told after connecting (what the app sends).</summary>
    public string Region { get; set; } = "GB";
}

/// <summary>A switch on the page: C1-C4 or "A" (the USB-A pair). TimerEnds = when the port goes off.</summary>
public sealed record ChargerSwitch(string Port, bool On, DateTimeOffset? TimerEnds, AnkerTime TurnOn, AnkerTime TurnOff, bool Priority);

/// <summary>The device on a USB-C port, as it introduces itself.</summary>
public sealed record ChargerDevice(string Name, string Code);

/// <summary>A device was charged: when, and whether the port was switched off for it.</summary>
public sealed record ChargerDone(DateTimeOffset Time, bool Off);

/// <summary>What the page shows live: connection state, the six ports, the switches.</summary>
public sealed record ChargerSnapshot(
    string Status,            // off | searching | connecting | pairing | online | error
    string? Message,
    DateTimeOffset? PairingUntil,
    string? Device,
    DateTimeOffset? Updated,
    IReadOnlyList<AnkerPort> Ports,
    double TotalWatts,
    IReadOnlyList<ChargerSwitch> Switches,                    // empty = this firmware does not tell
    IReadOnlyDictionary<string, ChargerDevice> Devices,
    IReadOnlyDictionary<string, ChargerDone> Charged,
    IReadOnlyDictionary<string, ChargeRule> Rules,
    IReadOnlyList<string> Faults,                             // heat, C1-C4, A
    string? Firmware,
    AnkerOptions? Options);                                   // null = not told yet

/// <summary>Latest charger state kept in memory (the history is written by <see cref="ChargerRecorder"/>).</summary>
public sealed class ChargerState(ChargeWatcher watcher)
{
    private readonly Lock _lock = new();
    private ChargerSnapshot _snapshot = new("off", null, null, null, null, [], 0, [],
        new Dictionary<string, ChargerDevice>(), new Dictionary<string, ChargerDone>(), watcher.Rules, [], null, null);

    public ChargerSnapshot Snapshot { get { lock (_lock) return _snapshot; } }

    public ChargerSnapshot SetStatus(string status, string? message = null, DateTimeOffset? pairingUntil = null, string? device = null)
    {
        lock (_lock)
        {
            _snapshot = _snapshot with { Status = status, Message = message, PairingUntil = pairingUntil, Device = device ?? _snapshot.Device };
            return _snapshot;
        }
    }

    /// <summary>New port values.</summary>
    public ChargerSnapshot SetPorts(IReadOnlyList<AnkerPort> ports)
    {
        lock (_lock)
        {
            var total = Math.Round(ports.Sum(p => p.Watts), 2);
            _snapshot = _snapshot with { Status = "online", Message = null, PairingUntil = null, Updated = DateTimeOffset.UtcNow, Ports = ports, TotalWatts = total, Charged = StillCharged(ports, _snapshot.Switches) };
            return _snapshot;
        }
    }

    /// <summary>The charger's settings: switches, timers, faults.</summary>
    public ChargerSnapshot SetSettings(AnkerSettings settings)
    {
        lock (_lock)
        {
            var now = DateTimeOffset.UtcNow;
            var switches = settings.Switches.Select(s =>
            {
                DateTimeOffset? ends = s.On && s.TimerOn && s.TimerRemaining > 0 ? now.AddSeconds(s.TimerRemaining) : null;
                // The same timer read again differs by a second or two: keep the first answer.
                var old = _snapshot.Switches.FirstOrDefault(x => x.Port == s.Port)?.TimerEnds;
                if (ends is { } e && old is { } o && (e - o).Duration() < TimeSpan.FromSeconds(4)) ends = o;
                return new ChargerSwitch(s.Port, s.On, ends, s.TurnOn, s.TurnOff, s.Priority);
            }).ToList();
            string[] names = ["heat", "C1", "C2", "C3", "C4", "A"];
            _snapshot = _snapshot with
            {
                Switches = switches,
                Faults = names.Where((_, i) => (settings.Faults & (1 << i)) != 0).ToList(),
                Firmware = settings.Firmware ?? _snapshot.Firmware,
                Options = settings.Options,
                Charged = StillCharged(_snapshot.Ports, switches),
            };
            return _snapshot;
        }
    }

    /// <summary>The devices on C1-C4; null = nothing changed.</summary>
    public ChargerSnapshot? SetDevices(IReadOnlyList<AnkerDevice?> devices)
    {
        lock (_lock)
        {
            var named = new Dictionary<string, ChargerDevice>();
            for (var i = 0; i < devices.Count; i++)
                if (devices[i] is { } d) named[$"C{i + 1}"] = new ChargerDevice(UsbNames.Name(d), $"{d.Vendor:X4}:{d.Product:X4}");
            if (named.Count == _snapshot.Devices.Count && named.All(x => _snapshot.Devices.GetValueOrDefault(x.Key) == x.Value)) return null;
            _snapshot = _snapshot with { Devices = named };
            return _snapshot;
        }
    }

    public ChargerSnapshot SetRules(IReadOnlyDictionary<string, ChargeRule> rules)
    {
        lock (_lock) return _snapshot = _snapshot with { Rules = rules };
    }

    public void SetCharged(string port, bool off)
    {
        lock (_lock)
            _snapshot = _snapshot with { Charged = new Dictionary<string, ChargerDone>(_snapshot.Charged) { [port] = new(DateTimeOffset.UtcNow, off) } };
    }

    // "Charged at 21:05" stays until the port is switched on again, or (port left on) the device
    // is unplugged. Right after switching off the charger may still report the old position.
    private IReadOnlyDictionary<string, ChargerDone> StillCharged(IReadOnlyList<AnkerPort> ports, IReadOnlyList<ChargerSwitch> switches)
    {
        if (_snapshot.Charged.Count == 0) return _snapshot.Charged;
        return _snapshot.Charged.Where(x => x.Value.Off
            ? DateTimeOffset.UtcNow - x.Value.Time < TimeSpan.FromSeconds(30) || switches.FirstOrDefault(s => s.Port == x.Key) is not { On: true }
            : ports.Any(p => (x.Key == "A" ? p.Name.StartsWith('A') : p.Name == x.Key) && p.Status != 0)).ToDictionary();
    }
}

public sealed record PortRequest(string? Port, bool On);
public sealed record TimerRequest(string? Port, int Minutes);
public sealed record RuleRequest(string? Port, string? Mode, double Watts, int Minutes);
public sealed record ScheduleRequest(string? Port, AnkerTime? TurnOn, AnkerTime? TurnOff);
public sealed record PriorityRequest(string[]? Ports);
public sealed record OptionRequest(string? Name, int Value);

/// <summary>Server -> browser push: "state" (the snapshot).</summary>
[FalconHub("charger")]
public sealed class ChargerHub(ChargerState state) : Hub
{
    public override async Task OnConnectedAsync()
    {
        await Clients.Caller.SendAsync("state", state.Snapshot);
        await base.OnConnectedAsync();
    }
}

/// <summary>
/// CHARGER: the Anker Prime Charger 250W over Bluetooth, locally (no Anker cloud): live power of
/// its six ports. The first connection must be confirmed on the charger itself (press the knob
/// when it asks); after that it recognises Falcon by the client token kept in the data folder.
/// </summary>
public sealed class ChargerModule : IFalconModule
{
    public string Id => "charger";
    public string Title => "CHARGER";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<ChargerOptions>(configuration.GetSection(ChargerOptions.Section));
        services.AddSingleton<ChargerState>();
        services.AddSingleton<ChargerRecorder>();
        services.AddSingleton<ChargeWatcher>();
        services.AddSingleton<ChargerFeed>();
        var options = configuration.GetSection(ChargerOptions.Section).Get<ChargerOptions>() ?? new ChargerOptions();
        if (string.Equals(options.Mode, "Demo", StringComparison.OrdinalIgnoreCase)) AddLink<ChargerDemoService>(services);
        else AddLink<AnkerChargerService>(services);
    }

    private static void AddLink<T>(IServiceCollection services) where T : class, IChargerLink, IHostedService
    {
        services.AddSingleton<T>();
        services.AddSingleton<IChargerLink>(sp => sp.GetRequiredService<T>());
        services.AddHostedService(sp => sp.GetRequiredService<T>());
    }

    // "A1" and "A2" mean the pair: the charger switches them together. Null = no such port.
    private static string? PortName(string? port) => port?.ToUpperInvariant() switch
    {
        "A" or "A1" or "A2" => "A",
        { } p when AnkerSession.Switchable.Contains(p) => p,
        _ => null,
    };

    private static IResult Bad(string message) => Results.Problem(message, statusCode: StatusCodes.Status400BadRequest);

    private static IResult UnknownPort() => Bad("Unknown port");

    private static IResult Sent(bool sent) => sent
        ? Results.NoContent()
        : Results.Problem("The charger is not connected", statusCode: StatusCodes.Status409Conflict);

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/charger/state - the latest snapshot (also for the dashboard tile).
        api.MapGet("/state", (ChargerState state) => state.Snapshot);

        // GET /api/charger/history/range and /history/days - the power kept for good (history.db).
        api.MapHistory(ChargerRecorder.Series);

        // POST /api/charger/port { port: "C1".."C4" | "A", on } - switch a port (A = A1 and A2 together).
        // 409 = not connected to the charger right now.
        api.MapPost("/port", (PortRequest body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (PortName(body.Port) is not { } port) return UnknownPort();
            logger.LogInformation("CHARGER: port {Port} {State} by {User}", port, body.On ? "on" : "off", user.Identity?.Name);
            return Sent(link.SetPort(port, body.On));
        });

        // POST /api/charger/timer { port, minutes } - switch the port off after 1-1440 minutes; 0 = cancel.
        api.MapPost("/timer", (TimerRequest body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (PortName(body.Port) is not { } port) return UnknownPort();
            if (body.Minutes is < 0 or > 1440) return Results.Problem("0 to 1440 minutes", statusCode: StatusCodes.Status400BadRequest);
            logger.LogInformation("CHARGER: port {Port} timer {Minutes} min by {User}", port, body.Minutes, user.Identity?.Name);
            return Sent(link.SetTimer(port, body.Minutes * 60));
        });

        // PUT /api/charger/schedule { port, turnOn, turnOff } - each { on, minute (of the day),
        // days (bit 0 = Monday; 0 = once) }, by the charger's clock. The charger keeps it itself.
        api.MapPut("/schedule", (ScheduleRequest body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (PortName(body.Port) is not { } port) return UnknownPort();
            if (body.TurnOn is not { Minute: >= 0 and < 1440, Days: >= 0 and < 128 } on || body.TurnOff is not { Minute: >= 0 and < 1440, Days: >= 0 and < 128 } off)
                return Bad("Minutes 0 to 1439, days 0 to 127");
            logger.LogInformation("CHARGER: port {Port} schedule by {User}: on {On}, off {Off}", port, user.Identity?.Name, on, off);
            return Sent(link.SetSchedule(port, on, off));
        });

        // PUT /api/charger/priority { ports: ["C1", "C3"] } - one or two USB-C ports served first;
        // switches to the priority mode. A change of mode interrupts all ports for about 8 seconds.
        api.MapPut("/priority", (PriorityRequest body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            var ports = (body.Ports ?? []).Select(PortName).OfType<string>().Distinct().ToList();
            if (ports.Count is < 1 or > 2 || ports.Contains("A") || ports.Count != body.Ports!.Length) return Bad("One or two of C1 to C4");
            logger.LogInformation("CHARGER: priority ports {Ports} by {User}", string.Join(", ", ports), user.Identity?.Name);
            return Sent(link.SetPriority(ports));
        });

        // PUT /api/charger/option { name, value } - a setting of the whole charger (AnkerSession.Settable).
        api.MapPut("/option", (OptionRequest body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (body.Name is null || !AnkerSession.Settable.TryGetValue(body.Name, out var option)) return Bad("Unknown setting");
            if (body.Value < option.Min || body.Value > option.Max) return Bad($"{option.Min} to {option.Max}");
            logger.LogInformation("CHARGER: {Name} = {Value} by {User}", body.Name, body.Value, user.Identity?.Name);
            return Sent(link.SetOption(body.Name, body.Value));
        });

        // PUT /api/charger/hours { from, to, days } - when the screen shows the clock.
        api.MapPut("/hours", (AnkerHours body, IChargerLink link, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (body is not { From: >= 0 and < 1440, To: >= 0 and < 1440, Days: >= 0 and < 128 }) return Bad("Minutes 0 to 1439, days 0 to 127");
            logger.LogInformation("CHARGER: screen hours by {User}: {Hours}", user.Identity?.Name, body);
            return Sent(link.SetScreenHours(body));
        });

        // PUT /api/charger/rule { port, mode: none | notify | off, watts, minutes } - what to do
        // when the device on the port is charged. The notification goes to whoever set it.
        api.MapPut("/rule", (RuleRequest body, ChargeWatcher watcher, ChargerFeed feed, ClaimsPrincipal user, ILogger<ChargerModule> logger) =>
        {
            if (PortName(body.Port) is not { } port) return UnknownPort();
            if (body.Mode is not ("none" or "notify" or "off") || !(body.Watts is >= 0.5 and <= 100) || body.Minutes is < 1 or > 120)
                return Results.Problem("Mode none, notify or off; 0.5 to 100 W; 1 to 120 minutes", statusCode: StatusCodes.Status400BadRequest);
            watcher.SetRule(port, new ChargeRule(body.Mode, Math.Round(body.Watts, 1), body.Minutes, user.FindFirstValue(ClaimTypes.NameIdentifier)));
            logger.LogInformation("CHARGER: port {Port}, when charged: {Mode} by {User}", port, body.Mode, user.Identity?.Name);
            feed.RulesChanged();
            return Results.NoContent();
        });

        // POST /api/charger/connect - try again now (after a missed confirmation on the charger).
        api.MapPost("/connect", (IChargerLink link) =>
        {
            link.ConnectNow();
            return Results.NoContent();
        });
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChargerHub>("/hubs/charger").RequireAuthorization(policy);
    }
}
