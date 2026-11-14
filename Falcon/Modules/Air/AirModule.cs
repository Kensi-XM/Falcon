using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Modules.Air;

/// <summary>Settings from the "Air" section of appsettings.json.</summary>
public sealed class AirOptions
{
    public const string Section = "Air";

    /// <summary>MAC address of the Qingping sensor (needed for BLE reading).</summary>
    public string DeviceMac { get; set; } = "";

    /// <summary>Until BLE is implemented, generate fake data.</summary>
    public bool DemoMode { get; set; } = true;

    public int IntervalSeconds { get; set; } = 10;
}

/// <summary>A single sensor reading.</summary>
public record AirReading(DateTimeOffset Time, int Co2, double Pm25, double Pm10, double Temperature, double Humidity);

/// <summary>Latest reading kept in memory (singleton - one instance for the whole app).</summary>
public sealed class AirState
{
    public AirReading? Latest { get; set; }
}

/// <summary>
/// SignalR hub for server -> browser push. There are no client-callable methods:
/// data is broadcast by a background service via IHubContext&lt;AirHub&gt;.
/// The client listens for the "reading" event.
/// </summary>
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

        // TODO: once BLE reading exists, register AddHostedService<QingpingBleService>() here.
        if (configuration.GetValue(AirOptions.Section + ":DemoMode", true))
            services.AddHostedService<AirDemoService>();
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/air/latest - latest value (for the Android app or the initial render).
        api.MapGet("/latest", (AirState state) =>
            state.Latest is { } r ? Results.Ok(r) : Results.NoContent());
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<AirHub>("/hubs/air").RequireAuthorization(policy);
    }
}
