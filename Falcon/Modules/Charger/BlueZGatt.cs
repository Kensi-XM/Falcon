using Tmds.DBus.Protocol;

namespace Falcon.Modules.Charger;

/// <summary>
/// The little of BlueZ's D-Bus API a GATT client needs: find a device, connect, find its
/// characteristics, subscribe to notifications and write. (AIR_MONITOR only listens to
/// advertisements; this one keeps a connection.) Message-building notes: see QingpingBleService.
/// </summary>
public static class BlueZGatt
{
    public const string BlueZ = "org.bluez";
    private const string Properties = "org.freedesktop.DBus.Properties";

    public sealed record DeviceInfo(string Path, string Address, string? Name, bool Connected);

    /// <summary>Every BlueZ object: path -> interface -> properties.</summary>
    public static Task<Dictionary<string, Dictionary<string, Dictionary<string, VariantValue>>>> GetObjectsAsync(DBusConnection connection)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, "/", "org.freedesktop.DBus.ObjectManager", "GetManagedObjects", null, MessageFlags.None);
        return connection.CallMethodAsync(w.CreateMessage(), static (Message m, object? _) =>
        {
            var reader = m.GetBodyReader();
            var result = new Dictionary<string, Dictionary<string, Dictionary<string, VariantValue>>>();
            var end = reader.ReadDictionaryStart();
            while (reader.HasNext(end))
            {
                var path = reader.ReadObjectPathAsString();
                var interfaces = new Dictionary<string, Dictionary<string, VariantValue>>();
                var end2 = reader.ReadDictionaryStart();
                while (reader.HasNext(end2))
                {
                    var iface = reader.ReadString();
                    interfaces[iface] = reader.ReadDictionaryOfStringToVariantValue();
                }
                result[path] = interfaces;
            }
            return result;
        }, null);
    }

    /// <summary>The devices BlueZ knows on an adapter.</summary>
    public static async Task<List<DeviceInfo>> GetDevicesAsync(DBusConnection connection, string adapterPath)
    {
        var devices = new List<DeviceInfo>();
        foreach (var (path, interfaces) in await GetObjectsAsync(connection))
        {
            if (!path.StartsWith(adapterPath + "/", StringComparison.Ordinal) ||
                !interfaces.TryGetValue("org.bluez.Device1", out var props)) continue;
            devices.Add(new DeviceInfo(path,
                props.TryGetValue("Address", out var a) ? Unwrap(a).GetString() : "",
                props.TryGetValue("Name", out var n) ? Unwrap(n).GetString() : null,
                props.TryGetValue("Connected", out var c) && Unwrap(c).GetBool()));
        }
        return devices;
    }

    /// <summary>Paths of the characteristics with these UUIDs under a device.</summary>
    public static async Task<Dictionary<string, string>> FindCharacteristicsAsync(DBusConnection connection, string devicePath, params string[] uuids)
    {
        var found = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (path, interfaces) in await GetObjectsAsync(connection))
        {
            if (!path.StartsWith(devicePath + "/", StringComparison.Ordinal) ||
                !interfaces.TryGetValue("org.bluez.GattCharacteristic1", out var props) ||
                !props.TryGetValue("UUID", out var uuid)) continue;
            var u = Unwrap(uuid).GetString();
            if (uuids.Contains(u, StringComparer.OrdinalIgnoreCase)) found[u] = path;
        }
        return found;
    }

    public static Task CallAsync(DBusConnection connection, string path, string iface, string member)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, path, iface, member, null, MessageFlags.None);
        return connection.CallMethodAsync(w.CreateMessage());
    }

    public static Task<VariantValue> GetAsync(DBusConnection connection, string path, string iface, string property)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, path, Properties, "Get", "ss", MessageFlags.None);
        w.WriteString(iface);
        w.WriteString(property);
        return connection.CallMethodAsync(w.CreateMessage(), static (Message m, object? _) => Unwrap(m.GetBodyReader().ReadVariantValue()), null);
    }

    /// <summary>GattCharacteristic1.WriteValue(value, {}) - BlueZ picks request or command.</summary>
    public static Task WriteAsync(DBusConnection connection, string characteristicPath, byte[] value)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, characteristicPath, "org.bluez.GattCharacteristic1", "WriteValue", "aya{sv}", MessageFlags.None);
        w.WriteArray(value);
        var dict = w.WriteDictionaryStart();
        w.WriteDictionaryEnd(dict);
        return connection.CallMethodAsync(w.CreateMessage());
    }

    /// <summary>Adapter1.SetDiscoveryFilter({ Transport: "le" }).</summary>
    public static Task SetLeFilterAsync(DBusConnection connection, string adapterPath)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, adapterPath, "org.bluez.Adapter1", "SetDiscoveryFilter", "a{sv}", MessageFlags.None);
        var dict = w.WriteDictionaryStart();
        w.WriteDictionaryEntryStart();
        w.WriteString("Transport");
        w.WriteVariantString("le");
        w.WriteDictionaryEnd(dict);
        return connection.CallMethodAsync(w.CreateMessage());
    }

    /// <summary>PropertiesChanged of one object: the changed properties.</summary>
    public static ValueTask<IDisposable> WatchPropertiesAsync(DBusConnection connection, string path, Action<Dictionary<string, VariantValue>> onChange) =>
        connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = Properties, Member = "PropertiesChanged", Path = path },
            static (Message m, object? _) =>
            {
                var reader = m.GetBodyReader();
                reader.ReadString(); // interface name
                return reader.ReadDictionaryOfStringToVariantValue();
            },
            (Notification<Dictionary<string, VariantValue>> n) => { if (n.HasValue) onChange(n.Value); },
            emitOnCapturedContext: false, flags: ObserverFlags.None, state: null);

    public static VariantValue Unwrap(VariantValue value)
    {
        while (value.Type == VariantValueType.Variant) value = value.GetVariantValue();
        return value;
    }
}
