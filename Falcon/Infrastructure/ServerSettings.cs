using System.Text.Json;
using Falcon.Infrastructure.Storage;

namespace Falcon.Infrastructure;

/// <summary>
/// Server-wide switches an admin changes in Falcon itself (USERS -> SERVER), not in the settings
/// file: kept as server-settings.json in the data folder (so it is in the backup), read once at
/// start. The settings file only gives the default for a switch nobody has touched yet.
///
///   PushEnabled - chat notifications through the browser makers' push services (Web Push).
///                 Off: Falcon never contacts Google / Microsoft / Mozilla / Apple.
/// </summary>
public sealed class ServerSettings
{
    private sealed record Values(bool? PushEnabled);

    private readonly string _file;
    private readonly bool _pushDefault;
    private readonly Lock _lock = new();
    private Values _values;

    public ServerSettings(FalconPaths paths, IConfiguration configuration, ILogger<ServerSettings> logger)
    {
        _file = Path.Combine(paths.DataDirectory, "server-settings.json");
        _pushDefault = configuration.GetValue("Falcon:Push:Enabled", true);
        _values = new Values(null);
        try
        {
            if (File.Exists(_file))
                _values = JsonSerializer.Deserialize<Values>(File.ReadAllText(_file), JsonSerializerOptions.Web) ?? _values;
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            logger.LogWarning(ex, "{File} could not be read - using the defaults", _file);
        }
    }

    public bool PushEnabled => _values.PushEnabled ?? _pushDefault;

    public void SetPushEnabled(bool on)
    {
        lock (_lock)
        {
            _values = _values with { PushEnabled = on };
            // Written to a temporary file first: a crash mid-write never leaves half a file.
            var temp = _file + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(_values, JsonSerializerOptions.Web));
            File.Move(temp, _file, overwrite: true);
        }
    }
}
