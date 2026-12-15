using Falcon.Infrastructure.History;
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

/// <summary>What the page shows live: connection state and the six ports.</summary>
public sealed record ChargerSnapshot(
    string Status,            // off | searching | connecting | pairing | online | error
    string? Message,
    DateTimeOffset? PairingUntil,
    string? Device,
    DateTimeOffset? Updated,
    IReadOnlyList<AnkerPort> Ports,
    double TotalWatts);

/// <summary>Latest charger state kept in memory (the history is written by <see cref="ChargerRecorder"/>).</summary>
public sealed class ChargerState
{
    private readonly Lock _lock = new();
    private ChargerSnapshot _snapshot = new("off", null, null, null, null, [], 0);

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
            _snapshot = _snapshot with { Status = "online", Message = null, PairingUntil = null, Updated = DateTimeOffset.UtcNow, Ports = ports, TotalWatts = total };
            return _snapshot;
        }
    }
}

public sealed record PortRequest(string? Port, bool On);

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
        services.AddSingleton<AnkerChargerService>();
        services.AddHostedService(sp => sp.GetRequiredService<AnkerChargerService>());
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/charger/state - the latest snapshot (also for the dashboard tile).
        api.MapGet("/state", (ChargerState state) => state.Snapshot);

        // GET /api/charger/history/range and /history/days - the power kept for good (history.db).
        api.MapHistory(ChargerRecorder.Series);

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
