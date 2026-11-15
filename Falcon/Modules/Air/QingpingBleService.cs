using Microsoft.AspNetCore.SignalR;
using Microsoft.Extensions.Options;
using Tmds.DBus.Protocol;

namespace Falcon.Modules.Air;

/// <summary>
/// Reads the Qingping air sensor over Bluetooth Low Energy (Air:Mode = "Ble", Linux only).
///
/// The sensor doesn't need pairing: it broadcasts its values in BLE advertisements.
/// We talk to BlueZ (the Linux Bluetooth service) over the system D-Bus:
///   1. ask the adapter to scan for LE devices (SetDiscoveryFilter + StartDiscovery);
///   2. listen for property changes of our device object (/org/bluez/hci0/dev_XX_XX_...),
///      in particular "ServiceData" (the sensor packet) and "RSSI" (signal strength);
///   3. decode the packet (QingpingParser) and broadcast it to browsers via SignalR.
/// If Bluetooth restarts or the connection drops, everything is set up again after 30 s.
/// The "falcon" service user needs the "bluetooth" group (see deploy/falcon.service).
/// </summary>
public sealed class QingpingBleService(
    AirState state,
    IHubContext<AirHub> hub,
    IOptions<AirOptions> options,
    ILogger<QingpingBleService> logger) : BackgroundService
{
    private const string BlueZ = "org.bluez";
    private const string PropertiesInterface = "org.freedesktop.DBus.Properties";
    private static readonly TimeSpan Keepalive = TimeSpan.FromSeconds(30);

    private DateTimeOffset _lastBroadcast;
    private DateTimeOffset _lastPacket;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var o = options.Value;
        if (!OperatingSystem.IsLinux())
        {
            logger.LogWarning("AIR: Bluetooth (BlueZ) works only on Linux - no sensor data. Use Air:Mode=Demo for development.");
            return;
        }
        if (string.IsNullOrWhiteSpace(o.DeviceMac))
        {
            logger.LogWarning("AIR: Air:DeviceMac is not set - no sensor data.");
            return;
        }

        var adapterPath = $"/org/bluez/{o.Adapter}";
        var devicePath = $"{adapterPath}/dev_{o.DeviceMac.Trim().ToUpperInvariant().Replace(':', '_')}";
        logger.LogInformation("AIR: listening for Qingping {Mac} via {Adapter}", o.DeviceMac, o.Adapter);

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await RunAsync(adapterPath, devicePath, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning("AIR: Bluetooth error: {Message}. Retrying in 30 s.", ex.Message);
            }

            try { await Task.Delay(TimeSpan.FromSeconds(30), stoppingToken); }
            catch (OperationCanceledException) { break; }
        }
    }

    private async Task RunAsync(string adapterPath, string devicePath, CancellationToken stoppingToken)
    {
        using var connection = new DBusConnection(DBusAddress.System!);
        await connection.ConnectAsync();
        var disconnected = connection.DisconnectedAsync();

        // Property changes of our sensor (each new advertisement updates ServiceData / RSSI).
        using var propertiesWatch = await connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = PropertiesInterface, Member = "PropertiesChanged", Path = devicePath },
            static (Message m, object? _) =>
            {
                var reader = m.GetBodyReader();
                reader.ReadString(); // interface name
                return reader.ReadDictionaryOfStringToVariantValue();
            },
            (Notification<Dictionary<string, VariantValue>> n) =>
            {
                if (n.HasValue) OnDeviceProperties(n.Value);
            },
            emitOnCapturedContext: false, flags: ObserverFlags.None, state: null);

        // The device object appears when BlueZ sees the sensor for the first time.
        using var addedWatch = await connection.AddMatchAsync(
            new MatchRule { Type = MessageType.Signal, Interface = "org.freedesktop.DBus.ObjectManager", Member = "InterfacesAdded", Arg0Path = devicePath },
            static (Message m, object? _) =>
            {
                var reader = m.GetBodyReader();
                reader.ReadObjectPathAsString();
                Dictionary<string, VariantValue>? device = null;
                var end = reader.ReadDictionaryStart();
                while (reader.HasNext(end))
                {
                    var iface = reader.ReadString();
                    var props = reader.ReadDictionaryOfStringToVariantValue();
                    if (iface == "org.bluez.Device1") device = props;
                }
                return device;
            },
            (Notification<Dictionary<string, VariantValue>?> n) =>
            {
                if (n.HasValue && n.Value is { } device) OnDeviceProperties(device);
            },
            emitOnCapturedContext: false, flags: ObserverFlags.None, state: null);

        // Scan for LE devices; DuplicateData = report every advertisement, not only the first one.
        await connection.CallMethodAsync(BuildDiscoveryFilter(connection, adapterPath));
        await StartDiscoveryAsync(connection, adapterPath);

        // The device may already be known - take its current values right away.
        await ReadCurrentValuesAsync(connection, devicePath);

        // Watchdog: keep the scan running (another program or a Bluetooth restart can stop it).
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(60));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                if (disconnected.IsCompleted)
                    throw new InvalidOperationException("D-Bus connection closed");

                if (!await GetBoolAsync(connection, adapterPath, "org.bluez.Adapter1", "Discovering"))
                {
                    logger.LogInformation("AIR: Bluetooth scan was stopped - starting it again");
                    await StartDiscoveryAsync(connection, adapterPath);
                }

                if (_lastPacket != default && DateTimeOffset.UtcNow - _lastPacket > TimeSpan.FromMinutes(5))
                    logger.LogWarning("AIR: no packets from the sensor for {Minutes:N0} min", (DateTimeOffset.UtcNow - _lastPacket).TotalMinutes);
            }
        }
        finally
        {
            // Be polite: stop our scan session (BlueZ keeps scanning if other programs still need it).
            try { await CallAsync(connection, adapterPath, "org.bluez.Adapter1", "StopDiscovery"); }
            catch (Exception) { /* connection may already be gone */ }
        }
    }

    private void OnDeviceProperties(Dictionary<string, VariantValue> props)
    {
        try
        {
            AirValues? values = null;
            int? rssi = null;

            if (props.TryGetValue("ServiceData", out var serviceData))
            {
                var data = Unwrap(serviceData).GetDictionary<string, VariantValue>();
                if (data.TryGetValue(QingpingParser.ServiceUuid, out var packet))
                    values = QingpingParser.Parse(Unwrap(packet).GetArray<byte>());
            }
            if (props.TryGetValue("RSSI", out var rssiValue))
                rssi = Unwrap(rssiValue).GetInt16();

            if (values is null && rssi is null) return;
            _lastPacket = DateTimeOffset.UtcNow;

            var (reading, changed) = state.Apply(values, rssi);

            // Send to browsers when a value changed, otherwise only as a periodic "still alive".
            if (changed || DateTimeOffset.UtcNow - _lastBroadcast >= Keepalive)
            {
                _lastBroadcast = DateTimeOffset.UtcNow;
                _ = hub.Clients.All.SendAsync("reading", reading);
            }
        }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "AIR: could not decode a sensor packet");
        }
    }

    private async Task ReadCurrentValuesAsync(DBusConnection connection, string devicePath)
    {
        var props = new Dictionary<string, VariantValue>();
        foreach (var name in new[] { "ServiceData", "RSSI" })
        {
            try
            {
                props[name] = await GetPropertyAsync(connection, devicePath, "org.bluez.Device1", name);
            }
            catch (DBusErrorReplyException)
            {
                // Not seen yet (no device object) or no such property right now - wait for signals.
            }
        }
        if (props.Count > 0) OnDeviceProperties(props);
    }

    private async Task StartDiscoveryAsync(DBusConnection connection, string adapterPath)
    {
        try
        {
            await CallAsync(connection, adapterPath, "org.bluez.Adapter1", "StartDiscovery");
        }
        catch (DBusErrorReplyException ex) when (ex.ErrorName == "org.bluez.Error.InProgress")
        {
            // Already scanning (our session or another program's) - fine.
        }
    }

    private static async Task<bool> GetBoolAsync(DBusConnection connection, string path, string iface, string property) =>
        Unwrap(await GetPropertyAsync(connection, path, iface, property)).GetBool();

    // org.freedesktop.DBus.Properties.Get(interface, property) -> variant
    private static Task<VariantValue> GetPropertyAsync(DBusConnection connection, string path, string iface, string property) =>
        connection.CallMethodAsync(BuildGet(connection, path, iface, property),
            static (Message m, object? _) => m.GetBodyReader().ReadVariantValue(), null);

    // Method call without arguments (StartDiscovery, StopDiscovery).
    private static Task CallAsync(DBusConnection connection, string path, string iface, string member) =>
        connection.CallMethodAsync(BuildCall(connection, path, iface, member));

    // Message building notes (Tmds.DBus.Protocol):
    //  - MessageWriter is a struct: never pass it to a lambda/helper by value, the body
    //    would be written into a copy and the message sent without it;
    //  - don't Dispose the writer after CreateMessage(): the message still uses its buffer.
    // A malformed message makes the bus drop the whole connection ("Connection closed by peer").

    private static MessageBuffer BuildCall(DBusConnection connection, string path, string iface, string member)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, path, iface, member, null, MessageFlags.None);
        return w.CreateMessage();
    }

    private static MessageBuffer BuildGet(DBusConnection connection, string path, string iface, string property)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, path, PropertiesInterface, "Get", "ss", MessageFlags.None);
        w.WriteString(iface);
        w.WriteString(property);
        return w.CreateMessage();
    }

    // Adapter1.SetDiscoveryFilter({ Transport: "le", DuplicateData: true }):
    // scan only Bluetooth LE and report every advertisement, not just the first one.
    private static MessageBuffer BuildDiscoveryFilter(DBusConnection connection, string adapterPath)
    {
        var w = connection.GetMessageWriter();
        w.WriteMethodCallHeader(BlueZ, adapterPath, "org.bluez.Adapter1", "SetDiscoveryFilter", "a{sv}", MessageFlags.None);
        var dict = w.WriteDictionaryStart();
        w.WriteDictionaryEntryStart();
        w.WriteString("Transport");
        w.WriteVariantString("le");
        w.WriteDictionaryEntryStart();
        w.WriteString("DuplicateData");
        w.WriteVariantBool(true);
        w.WriteDictionaryEnd(dict);
        return w.CreateMessage();
    }

    // D-Bus variants may be nested ("v" inside "a{sv}") - get to the actual value.
    private static VariantValue Unwrap(VariantValue value)
    {
        while (value.Type == VariantValueType.Variant) value = value.GetVariantValue();
        return value;
    }
}
