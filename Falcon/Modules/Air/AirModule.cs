using Falcon.Infrastructure.History;
using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Air;

/// <summary>Settings from the "Air" section of appsettings.json.</summary>
public sealed class AirOptions
{
    public const string Section = "Air";

    /// <summary>"Ble" = read the real Qingping sensor over Bluetooth (Linux only); "Demo" = random values.</summary>
    public string Mode { get; set; } = "Ble";

    /// <summary>MAC address of the Qingping sensor, e.g. CC:B5:D1:31:8E:78.</summary>
    public string DeviceMac { get; set; } = "";

    /// <summary>Bluetooth adapter name (see "bluetoothctl list"), usually hci0.</summary>
    public string Adapter { get; set; } = "hci0";

    /// <summary>After this many seconds without packets the sensor is shown as offline.</summary>
    public int StaleAfterSeconds { get; set; } = 120;

    /// <summary>Demo mode only: seconds between fake readings.</summary>
    public int IntervalSeconds { get; set; } = 10;

    public bool IsBle => string.Equals(Mode, "Ble", StringComparison.OrdinalIgnoreCase);
}

/// <summary>Latest sensor values. Fields the sensor has never reported are null.</summary>
public record AirReading(
    DateTimeOffset Time,
    int? Co2,
    double? Pm25,
    double? Pm10,
    double? Temperature,
    double? Humidity,
    int? Battery,
    int? Rssi);

/// <summary>Latest reading kept in memory (singleton - one instance for the whole app).</summary>
public sealed class AirState
{
    private readonly Lock _lock = new();
    private AirReading? _latest;

    public AirReading? Latest
    {
        get { lock (_lock) return _latest; }
    }

    /// <summary>
    /// Merges new values into the latest reading (a packet may carry only some values).
    /// Returns the merged reading and whether any measured value changed.
    /// </summary>
    public (AirReading Reading, bool Changed) Apply(AirValues? values, int? rssi)
    {
        lock (_lock)
        {
            var old = _latest;
            var merged = new AirReading(
                DateTimeOffset.UtcNow,
                values?.Co2 ?? old?.Co2,
                values?.Pm25 ?? old?.Pm25,
                values?.Pm10 ?? old?.Pm10,
                values?.Temperature ?? old?.Temperature,
                values?.Humidity ?? old?.Humidity,
                values?.Battery ?? old?.Battery,
                rssi ?? old?.Rssi);

            var changed = old is null ||
                          merged.Co2 != old.Co2 || merged.Pm25 != old.Pm25 || merged.Pm10 != old.Pm10 ||
                          merged.Temperature != old.Temperature || merged.Humidity != old.Humidity ||
                          merged.Battery != old.Battery;

            _latest = merged;
            return (merged, changed);
        }
    }
}

/// <summary>
/// SignalR hub for server -> browser push. There are no client-callable methods:
/// data is broadcast by a background service via IHubContext&lt;AirHub&gt;.
/// The client listens for the "reading" event.
/// </summary>
[FalconHub("air")]
public sealed class AirHub(AirState state) : Hub
{
    public override async Task OnConnectedAsync()
    {
        // Send the latest value to a new client right away instead of waiting for the next one.
        if (state.Latest is { } latest)
            await Clients.Caller.SendAsync("reading", latest);
        await base.OnConnectedAsync();
    }
}

/// <summary>Qingping air sensor monitoring.</summary>
public sealed class AirModule : IFalconModule
{
    public string Id => "air";
    public string Title => "AIR_MONITOR";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.Configure<AirOptions>(configuration.GetSection(AirOptions.Section));
        services.AddSingleton<AirState>();

        var options = configuration.GetSection(AirOptions.Section).Get<AirOptions>() ?? new AirOptions();
        if (options.IsBle)
            services.AddHostedService<QingpingBleService>();
        else
            services.AddHostedService<AirDemoService>();
        services.AddHostedService<AirRecorder>();
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/air/latest - latest value (for the Android app or the initial render).
        api.MapGet("/latest", (AirState state) =>
            state.Latest is { } r ? Results.Ok(r) : Results.NoContent());

        // GET /api/air/history/range and /history/days - 5-minute averages kept for good (history.db).
        api.MapHistory(AirRecorder.Series);

        // GET /api/air/config - where the data comes from and when to show "offline".
        api.MapGet("/config", (IOptions<AirOptions> options) => new
        {
            source = options.Value.IsBle ? "ble" : "demo",
            staleAfterSeconds = options.Value.StaleAfterSeconds,
        });
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<AirHub>("/hubs/air").RequireAuthorization(policy);
    }
}
