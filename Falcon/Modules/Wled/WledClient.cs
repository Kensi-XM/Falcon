using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.Caching.Memory;

namespace Falcon.Modules.Wled;

/// <summary>Settings from the "Wled" section of appsettings.json.</summary>
public sealed class WledOptions
{
    public const string Section = "Wled";

    /// <summary>Controller IP or host name, e.g. 192.168.2.65.</summary>
    public string Host { get; set; } = "";

    public int TimeoutSeconds { get; set; } = 4;
}

/// <summary>Strip state for the frontend (main segment only).</summary>
public record WledState(
    bool On,
    int Brightness,          // 1..255
    int Preset,              // -1 = none
    int[] Color,             // [r, g, b] or [r, g, b, w] for RGBW strips
    int Effect,
    int Speed,               // 0..255
    int Intensity,           // 0..255
    int Palette,
    bool NightlightOn,
    int NightlightMinutes);

public record WledInfo(string Name, string Version, int LedCount, bool Rgbw, int? WifiSignal, int? PowerMilliamps);

public record WledItem(int Id, string Name);

/// <summary>
/// Partial change of the strip. Only fields that are set are sent to WLED.
/// Used by PATCH /api/wled/state (web UI and a future Android app).
/// </summary>
public record WledPatch(
    bool? On = null,
    int? Brightness = null,
    int[]? Color = null,
    int? Effect = null,
    int? Speed = null,
    int? Intensity = null,
    int? Palette = null,
    int? Preset = null,
    bool? NightlightOn = null,
    int? NightlightMinutes = null);

public sealed class WledNotConfiguredException()
    : Exception("WLED is not configured: set Wled:Host in appsettings.json");

/// <summary>WLED answered, but with an error status (bad command, busy...).</summary>
public sealed class WledErrorException(int status)
    : Exception($"WLED rejected the command (HTTP {status})")
{
    public int Status { get; } = status;
}

/// <summary>
/// Wrapper around the WLED JSON API (https://kno.wled.ge/interfaces/json-api/).
/// </summary>
public sealed class WledClient(HttpClient http, IMemoryCache cache)
{
    public async Task<WledState> GetStateAsync(CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(await GetStringAsync("json/state", ct));
        return ParseState(doc.RootElement);
    }

    /// <summary>Applies a partial change and returns the new state (one round trip).</summary>
    public async Task<WledState> ApplyAsync(WledPatch patch, CancellationToken ct)
    {
        var body = new JsonObject { ["v"] = true }; // "v": WLED answers with the full new state
        if (patch.On is { } on) body["on"] = on;
        if (patch.Brightness is { } bri) body["bri"] = Math.Clamp(bri, 1, 255);
        if (patch.Preset is { } ps) body["ps"] = ps;

        var seg = new JsonObject();
        if (patch.Color is { Length: >= 3 } c)
        {
            seg["col"] = new JsonArray(new JsonArray(c.Take(4).Select(x => (JsonNode?)Math.Clamp(x, 0, 255)).ToArray()));
        }
        if (patch.Effect is { } fx) seg["fx"] = fx;
        if (patch.Speed is { } sx) seg["sx"] = Math.Clamp(sx, 0, 255);
        if (patch.Intensity is { } ix) seg["ix"] = Math.Clamp(ix, 0, 255);
        if (patch.Palette is { } pal) seg["pal"] = pal;
        if (seg.Count > 0) body["seg"] = new JsonArray(seg); // applies to the main segment

        if (patch.NightlightOn is { } nlOn)
        {
            var nl = new JsonObject { ["on"] = nlOn, ["mode"] = 1, ["tbri"] = 0 }; // mode 1 = fade out
            if (patch.NightlightMinutes is { } min) nl["dur"] = Math.Clamp(min, 1, 255);
            body["nl"] = nl;
            if (nlOn) body["on"] = true;
        }

        using var doc = JsonDocument.Parse(await PostJsonAsync("json/state", body.ToJsonString(), ct));
        // With "v": true WLED returns the state, sometimes wrapped in { "state": ... }.
        var root = doc.RootElement.TryGetProperty("state", out var st) ? st : doc.RootElement;
        return root.TryGetProperty("on", out _) ? ParseState(root) : await GetStateAsync(ct);
    }

    public async Task<WledInfo> GetInfoAsync(CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(await GetStringAsync("json/info", ct));
        var r = doc.RootElement;
        var leds = r.GetProperty("leds");
        int? Int(JsonElement e, string name) => e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : null;
        return new WledInfo(
            r.TryGetProperty("name", out var n) ? n.GetString() ?? "WLED" : "WLED",
            r.TryGetProperty("ver", out var ver) ? ver.GetString() ?? "" : "",
            Int(leds, "count") ?? 0,
            leds.TryGetProperty("rgbw", out var w) && w.ValueKind == JsonValueKind.True,
            r.TryGetProperty("wifi", out var wifi) ? Int(wifi, "signal") : null,
            Int(leds, "pwr"));
    }

    /// <summary>Effect list without the reserved placeholders. Cached: it never changes at runtime.</summary>
    public Task<IReadOnlyList<WledItem>> GetEffectsAsync(CancellationToken ct) => GetNamesAsync("json/effects", ct);

    public Task<IReadOnlyList<WledItem>> GetPalettesAsync(CancellationToken ct) => GetNamesAsync("json/palettes", ct);

    public async Task<IReadOnlyList<WledItem>> GetPresetsAsync(CancellationToken ct)
    {
        // presets.json: { "0": {}, "1": { "n": "Evening", ... }, "2": { ... } }
        using var doc = JsonDocument.Parse(await GetStringAsync("presets.json", ct));
        var result = new List<WledItem>();
        foreach (var p in doc.RootElement.EnumerateObject())
        {
            if (!int.TryParse(p.Name, out var id) || id == 0) continue;
            var name = p.Value.TryGetProperty("n", out var n) ? n.GetString() : null;
            result.Add(new WledItem(id, string.IsNullOrWhiteSpace(name) ? $"Preset {id}" : name));
        }
        return result.OrderBy(p => p.Id).ToList();
    }

    private async Task<IReadOnlyList<WledItem>> GetNamesAsync(string path, CancellationToken ct)
    {
        EnsureConfigured();
        var key = $"wled:{http.BaseAddress}:{path}";
        if (cache.TryGetValue(key, out IReadOnlyList<WledItem>? cached) && cached is not null) return cached;

        var names = JsonSerializer.Deserialize<string[]>(await GetStringAsync(path, ct)) ?? [];
        IReadOnlyList<WledItem> items = names
            .Select((name, id) => new WledItem(id, name))
            .Where(x => x.Name is not ("RSVD" or "-" or ""))
            .ToList();
        cache.Set(key, items, TimeSpan.FromHours(6));
        return items;
    }

    private static WledState ParseState(JsonElement r)
    {
        int Int(JsonElement e, string name, int fallback = 0) =>
            e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : fallback;

        // Main segment ("mainseg") holds color/effect/palette.
        var segIndex = Int(r, "mainseg");
        JsonElement seg = default;
        if (r.TryGetProperty("seg", out var segs) && segs.ValueKind == JsonValueKind.Array && segs.GetArrayLength() > 0)
        {
            seg = segs.EnumerateArray().FirstOrDefault(s => Int(s, "id", -1) == segIndex);
            if (seg.ValueKind != JsonValueKind.Object) seg = segs[0];
        }

        int[] color = [0, 0, 0];
        if (seg.ValueKind == JsonValueKind.Object && seg.TryGetProperty("col", out var cols) &&
            cols.ValueKind == JsonValueKind.Array && cols.GetArrayLength() > 0 && cols[0].ValueKind == JsonValueKind.Array)
        {
            color = cols[0].EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Number).Select(x => x.GetInt32()).ToArray();
        }

        var nl = r.TryGetProperty("nl", out var nlEl) ? nlEl : default;
        var hasSeg = seg.ValueKind == JsonValueKind.Object;
        return new WledState(
            On: r.TryGetProperty("on", out var on) && on.ValueKind == JsonValueKind.True,
            Brightness: Int(r, "bri", 128),
            Preset: Int(r, "ps", -1),
            Color: color,
            Effect: hasSeg ? Int(seg, "fx") : 0,
            Speed: hasSeg ? Int(seg, "sx", 128) : 128,
            Intensity: hasSeg ? Int(seg, "ix", 128) : 128,
            Palette: hasSeg ? Int(seg, "pal") : 0,
            NightlightOn: nl.ValueKind == JsonValueKind.Object && nl.TryGetProperty("on", out var nlOn) && nlOn.ValueKind == JsonValueKind.True,
            NightlightMinutes: nl.ValueKind == JsonValueKind.Object ? Int(nl, "dur", 30) : 30);
    }

    private async Task<string> GetStringAsync(string path, CancellationToken ct)
    {
        EnsureConfigured();
        using var response = await http.GetAsync(path, ct);
        if (!response.IsSuccessStatusCode) throw new WledErrorException((int)response.StatusCode);
        return await response.Content.ReadAsStringAsync(ct);
    }

    private async Task<string> PostJsonAsync(string path, string json, CancellationToken ct)
    {
        EnsureConfigured();
        // StringContent sends a Content-Length. PostAsJsonAsync streams the body with
        // "Transfer-Encoding: chunked", which the ESP32 web server rejects with 400.
        using var content = new StringContent(json, Encoding.UTF8, "application/json");
        using var response = await http.PostAsync(path, content, ct);
        if (!response.IsSuccessStatusCode) throw new WledErrorException((int)response.StatusCode);
        return await response.Content.ReadAsStringAsync(ct);
    }

    private void EnsureConfigured()
    {
        if (http.BaseAddress is null) throw new WledNotConfiguredException();
    }
}
