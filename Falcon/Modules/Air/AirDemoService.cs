using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Air;

/// <summary>
/// Background service (a BackgroundService runs for as long as the server runs).
/// Every N seconds it makes up a reading and broadcasts it to all connected
/// browsers via SignalR. A real BLE receiver will replace it later -
/// the frontend won't need to change.
/// </summary>
public sealed class AirDemoService(
    AirState state,
    IHubContext<AirHub> hub,
    IOptions<AirOptions> options,
    ILogger<AirDemoService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        logger.LogInformation("AIR: demo mode, readings are random");
        var interval = TimeSpan.FromSeconds(Math.Max(1, options.Value.IntervalSeconds));
        using var timer = new PeriodicTimer(interval);

        try
        {
            await RunAsync(timer, stoppingToken);
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }

    private async Task RunAsync(PeriodicTimer timer, CancellationToken stoppingToken)
    {
        var co2 = 600.0;
        do
        {
            co2 = Math.Clamp(co2 + Random.Shared.Next(-40, 45), 400, 2000);
            var reading = new AirReading(
                Time: DateTimeOffset.UtcNow,
                Co2: (int)co2,
                Pm25: Math.Round(5 + Random.Shared.NextDouble() * 20, 1),
                Pm10: Math.Round(10 + Random.Shared.NextDouble() * 30, 1),
                Temperature: Math.Round(21 + Random.Shared.NextDouble() * 3, 1),
                Humidity: Math.Round(40 + Random.Shared.NextDouble() * 15, 1));

            state.Latest = reading;
            await hub.Clients.All.SendAsync("reading", reading, stoppingToken);
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }
}
