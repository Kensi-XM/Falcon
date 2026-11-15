using Falcon.Infrastructure;
using Falcon.Infrastructure.Modules;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Wled;

public record PowerRequest(bool On);

/// <summary>
/// WLED LED strip control. Our server acts as a proxy:
/// browser -> /api/wled/... -> Falcon -> http://WLED-IP/json/....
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
        services.AddMemoryCache();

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
        // GET /api/wled/state    - power, brightness, color, effect, palette, nightlight
        api.MapGet("/state", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetStateAsync(ct))));

        // PATCH /api/wled/state  { "brightness": 128, "color": [255,120,0], "effect": 9, ... }
        // Only the fields that are present are changed; the answer is the new state.
        api.MapPatch("/state", (WledPatch patch, WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.ApplyAsync(patch, ct))));

        // POST /api/wled/power   { "on": true }   (used by the dashboard quick actions)
        api.MapPost("/power", (PowerRequest req, WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.ApplyAsync(new WledPatch(On: req.On), ct))));

        // GET /api/wled/info     - name, LED count, RGBW, Wi-Fi signal, current draw
        api.MapGet("/info", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetInfoAsync(ct))));

        // GET /api/wled/effects | /palettes | /presets  - lists for the pickers
        api.MapGet("/effects", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetEffectsAsync(ct))));
        api.MapGet("/palettes", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetPalettesAsync(ct))));
        api.MapGet("/presets", (WledClient wled, CancellationToken ct) =>
            Call(async () => Results.Ok(await wled.GetPresetsAsync(ct))));
    }

    /// <summary>Shared error handling: not configured (503), WLED error (502), unreachable (504).</summary>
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
        catch (WledErrorException ex)
        {
            return ApiErrors.Problem("WledError", ex.Message, StatusCodes.Status502BadGateway);
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            return ApiErrors.Problem("WledUnreachable", $"WLED is not responding: {ex.Message}", StatusCodes.Status504GatewayTimeout);
        }
    }
}
