using Falcon.Infrastructure;
using Falcon.Infrastructure.Modules;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Wled;

public record PowerRequest(bool On);
public record PresetRequest(int Id);
public record ColorRequest(byte R, byte G, byte B);

/// <summary>
/// WLED LED strip control. Our server acts as a proxy:
/// browser -> /api/wled/... -> Falcon -> http://WLED-IP/json/state.
/// This keeps the strip's IP hidden from the outside and enforces user permissions.
/// </summary>
public sealed class WledModule : IFalconModule
{
    public string Id => "wled";
    public string Title => "LED_CONTROL";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        // The "Wled" section of appsettings.json is bound to a WledOptions object.
        services.Configure<WledOptions>(configuration.GetSection(WledOptions.Section));

        // Typed HTTP client: ASP.NET manages the underlying connections for us.
        services.AddHttpClient<WledClient>((sp, http) =>
        {
            var options = sp.GetRequiredService<IOptions<WledOptions>>().Value;
            if (!string.IsNullOrWhiteSpace(options.Host))
                http.BaseAddress = new Uri($"http://{options.Host}/");
            http.Timeout = TimeSpan.FromSeconds(options.TimeoutSeconds);
        });
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET  /api/wled/state
        api.MapGet("/state", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetStateAsync(ct))));

        // GET  /api/wled/presets
        api.MapGet("/presets", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetPresetsAsync(ct))));

        // POST /api/wled/power   { "on": true }
        api.MapPost("/power", (PowerRequest req, WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.SetStateAsync(new { on = req.On }, ct))));

        // POST /api/wled/preset  { "id": 1 }
        api.MapPost("/preset", (PresetRequest req, WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.SetStateAsync(new { ps = req.Id }, ct))));

        // POST /api/wled/color   { "r": 255, "g": 120, "b": 0 }
        api.MapPost("/color", (ColorRequest req, WledClient wled, CancellationToken ct) =>
            // int[] on purpose: a byte[] would be serialized as a base64 string and WLED answers 400.
            Call(async () => Results.Ok(await wled.SetStateAsync(
                new { on = true, seg = new[] { new { col = new[] { new int[] { req.R, req.G, req.B } } } } }, ct))));
    }

    /// <summary>Shared error handling for strip communication -> 502/503 with a readable message.</summary>
    private static async Task<IResult> Call(Func<Task<IResult>> action)
    {
        try
        {
            return await action();
        }
        catch (WledNotConfiguredException ex)
        {
            return ApiErrors.Problem("WledNotConfigured", ex.Message, StatusCodes.Status503ServiceUnavailable);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            return ApiErrors.Problem("WledUnreachable", $"WLED is not responding: {ex.Message}", StatusCodes.Status502BadGateway);
        }
    }
}
