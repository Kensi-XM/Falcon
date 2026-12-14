using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Modules.Charger;

/// <summary>Settings from the "Charger" section of appsettings.json.</summary>
public sealed class ChargerOptions
{
    public const string Section = "Charger";

    /// <summary>Bluetooth address of the charger; empty = the first "A2345_xxxx" Bluetooth finds.</summary>
    public string DeviceMac { get; set; } = "";

    /// <summary>Bluetooth adapter name (see "bluetoothctl list"), usually hci0.</summary>
    public string Adapter { get; set; } = "hci0";

    /// <summary>Two-letter region the charger is told after connecting (what the app sends).</summary>
    public string Region { get; set; } = "GB";
}

/// <summary>What the page shows: connection state, the six ports, a day of total power.</summary>
public sealed record ChargerSnapshot(
    string Status,            // off | searching | connecting | pairing | online | error
    string? Message,
    DateTimeOffset? PairingUntil,
    string? Device,
    DateTimeOffset? Updated,
    IReadOnlyList<AnkerPort> Ports,
    double TotalWatts);

/// <summary>Latest charger state kept in memory, plus per-minute averages of the total for 24 h.</summary>
public sealed class ChargerState
{
    public sealed record Sample(DateTimeOffset Time, double Watts);

    private readonly Lock _lock = new();
    private ChargerSnapshot _snapshot = new("off", null, null, null, null, [], 0);
    private readonly LinkedList<Sample> _history = new();
    private DateTimeOffset _minute;
    private double _sum;
    private int _count;

    public ChargerSnapshot Snapshot { get { lock (_lock) return _snapshot; } }

    public IReadOnlyList<Sample> History { get { lock (_lock) return [.. _history]; } }

    public ChargerSnapshot SetStatus(string status, string? message = null, DateTimeOffset? pairingUntil = null, string? device = null)
    {
        lock (_lock)
        {
            _snapshot = _snapshot with { Status = status, Message = message, PairingUntil = pairingUntil, Device = device ?? _snapshot.Device };
            return _snapshot;
        }
    }

    /// <summary>New port values; returns the snapshot and a finished minute sample, if one ended.</summary>
    public (ChargerSnapshot Snapshot, Sample? Minute) SetPorts(IReadOnlyList<AnkerPort> ports)
    {
        lock (_lock)
        {
            var now = DateTimeOffset.UtcNow;
            var total = Math.Round(ports.Sum(p => p.Watts), 2);
            _snapshot = _snapshot with { Status = "online", Message = null, PairingUntil = null, Updated = now, Ports = ports, TotalWatts = total };

            Sample? done = null;
            var minute = new DateTimeOffset(now.Year, now.Month, now.Day, now.Hour, now.Minute, 0, TimeSpan.Zero);
            if (minute != _minute && _count > 0)
            {
                done = new Sample(_minute, Math.Round(_sum / _count, 2));
                _history.AddLast(done);
                while (_history.Count > 24 * 60) _history.RemoveFirst();
                _sum = 0;
                _count = 0;
            }
            _minute = minute;
            _sum += total;
            _count++;
            return (_snapshot, done);
        }
    }
}

public sealed record PortRequest(string? Port, bool On);

/// <summary>Server -> browser push: "state" (snapshot) and "minute" (a new history point).</summary>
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
        services.AddSingleton<AnkerChargerService>();
        services.AddHostedService(sp => sp.GetRequiredService<AnkerChargerService>());
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/charger/state - the latest snapshot (also for the dashboard tile).
        api.MapGet("/state", (ChargerState state) => state.Snapshot);

        // GET /api/charger/history - per-minute averages of the total power, last 24 h.
        api.MapGet("/history", (ChargerState state) => state.History);

        // POST /api/charger/port { port: "C1".."C4" | "A", on } - switch a port (A = A1 and A2 together).
        // 409 = not connected to the charger right now.
        api.MapPost("/port", (PortRequest body, AnkerChargerService service) =>
        {
            try
            {
                return service.SetPort(body.Port ?? "", body.On)
                    ? Results.NoContent()
                    : Results.Problem("The charger is not connected", statusCode: StatusCodes.Status409Conflict);
            }
            catch (ArgumentException ex)
            {
                return Results.Problem(ex.Message, statusCode: StatusCodes.Status400BadRequest);
            }
        });

        // POST /api/charger/connect - try again now (after a missed confirmation on the charger).
        api.MapPost("/connect", (AnkerChargerService service) =>
        {
            service.ConnectNow();
            return Results.NoContent();
        });
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChargerHub>("/hubs/charger").RequireAuthorization(policy);
    }
}
