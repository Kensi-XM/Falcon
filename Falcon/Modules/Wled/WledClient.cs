using System.Text.Json;

namespace Falcon.Modules.Wled;

/// <summary>Settings from the "Wled" section of appsettings.json.</summary>
public sealed class WledOptions
{
    public const string Section = "Wled";

    /// <summary>Controller IP or host name, e.g. 192.168.1.50.</summary>
    public string Host { get; set; } = "";

    public int TimeoutSeconds { get; set; } = 3;
}

/// <summary>Simplified strip state for the frontend.</summary>
public record WledState(bool On, int Brightness, int Preset);

public record WledPreset(int Id, string Name);

public sealed class WledNotConfiguredException()
    : Exception("WLED is not configured: set Wled:Host in appsettings.json");

/// <summary>
/// Wrapper around the WLED JSON API (https://kno.wled.ge/interfaces/json-api/).
/// </summary>
public sealed class WledClient(HttpClient http)
{
    // WLED response format: { "on": true, "bri": 128, "ps": 1, ... }
    private sealed record RawState(bool On, int Bri, int Ps);

    public async Task<WledState> GetStateAsync(CancellationToken ct)
    {
        EnsureConfigured();
        var raw = await http.GetFromJsonAsync<RawState>("json/state", ct)
                  ?? throw new HttpRequestException("Empty response from WLED");
        return new WledState(raw.On, raw.Bri, raw.Ps);
    }

    /// <summary>Sends a partial state such as { on = false } and returns the new state.</summary>
    public async Task<WledState> SetStateAsync(object patch, CancellationToken ct)
    {
        EnsureConfigured();
        var response = await http.PostAsJsonAsync("json/state", patch, ct);
        response.EnsureSuccessStatusCode();
        return await GetStateAsync(ct);
    }

    public async Task<IReadOnlyList<WledPreset>> GetPresetsAsync(CancellationToken ct)
    {
        EnsureConfigured();
        // presets.json: { "0": {}, "1": { "n": "Evening", ... }, "2": { ... } }
        using var doc = JsonDocument.Parse(await http.GetStringAsync("presets.json", ct));

        var result = new List<WledPreset>();
        foreach (var p in doc.RootElement.EnumerateObject())
        {
            if (!int.TryParse(p.Name, out var id) || id == 0) continue;
            var name = p.Value.TryGetProperty("n", out var n) ? n.GetString() : null;
            result.Add(new WledPreset(id, name ?? $"Preset {id}"));
        }
        return result.OrderBy(p => p.Id).ToList();
    }

    private void EnsureConfigured()
    {
        if (http.BaseAddress is null) throw new WledNotConfiguredException();
    }
}
