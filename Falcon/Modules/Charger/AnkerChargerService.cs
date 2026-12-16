using System.Threading.Channels;
using Falcon.Infrastructure.Storage;
using Microsoft.Extensions.Options;
using Tmds.DBus.Protocol;

namespace Falcon.Modules.Charger;

/// <summary>
/// Keeps a Bluetooth connection to the Anker Prime Charger 250W (Linux / BlueZ only):
///   1. find it (Charger:DeviceMac, or the first "A2345_xxxx" in a scan);
///   2. connect, subscribe to its notify characteristic, run the encrypted negotiation
///      (<see cref="AnkerSession"/>) and register Falcon's client token;
///   3. the first time, the charger asks for a press on its knob: the page shows a countdown;
///      missed = wait for CONNECT on the page (a new attempt asks the charger again);
///   4. once authorized: keep-alive every 10 s, port values pushed to the page via SignalR.
/// Any drop or silence = connect again after 20 s.
/// Only one Bluetooth client at a time: while Falcon is connected the Anker app reaches the
/// charger over Wi-Fi only.
/// </summary>
public sealed class AnkerChargerService(
    ChargerFeed feed,
    IOptions<ChargerOptions> options,
    FalconPaths paths,
    ILogger<AnkerChargerService> logger) : BackgroundService, IChargerLink
{
    private const string NotifyUuid = "8c850003-0302-41c5-b46e-cf057c562025";
    private const string WriteUuid = "8c850002-0302-41c5-b46e-cf057c562025";
    private static readonly TimeSpan RetryDelay = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan SilenceLimit = TimeSpan.FromSeconds(60);

    private TaskCompletionSource _connectNow = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // The live connection, for commands from the page (null while not authorized).
    private volatile AnkerSession? _session;
    private volatile ChannelWriter<byte[]>? _outgoing;

    /// <summary>The page's CONNECT: stop waiting and try now.</summary>
    public void ConnectNow() => _connectNow.TrySetResult();

    public bool SetPort(string port, bool on) => Send(s => s.SetPort(port, on));

    public bool SetTimer(string port, int seconds) => Send(s => s.SetTimer(port, seconds));

    public bool SetSchedule(string port, AnkerTime turnOn, AnkerTime turnOff) =>
        Send(s => s.SetSchedule(port, true, turnOn), s => s.SetSchedule(port, false, turnOff));

    public bool SetPriority(IReadOnlyList<string> ports) => Send(s => s.SetPriority(ports));

    public bool SetOption(string name, int value) => Send(s => s.SetOption(name, value));

    public bool SetScreenHours(AnkerHours hours) => Send(s => s.SetScreenHours(hours));

    // Commands, then the settings again: the page shows what the charger really did.
    private bool Send(params Func<AnkerSession, byte[]>[] commands)
    {
        if (_session is not { Authorized: true } session || _outgoing is not { } outgoing) return false;
        foreach (var command in commands)
            if (!outgoing.TryWrite(command(session))) return false;
        _ = Task.Run(async () =>
        {
            await Task.Delay(700);
            await RefreshAsync(session, outgoing);
        });
        return true;
    }

    // Asking for the settings pauses the live readings; the keep-alive starts them again.
    private static async Task RefreshAsync(AnkerSession session, ChannelWriter<byte[]> outgoing)
    {
        outgoing.TryWrite(session.RequestSettings());
        await Task.Delay(400);
        outgoing.TryWrite(session.KeepAlive());
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (!OperatingSystem.IsLinux())
        {
            feed.Status("error", "Bluetooth (BlueZ) works only on Linux");
            return;
        }
        var token = ClientToken();
        var waitForUser = false;

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                waitForUser = await RunAsync(token, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                logger.LogWarning("CHARGER: {Message}. Retrying in {Seconds} s.", ex.Message, RetryDelay.TotalSeconds);
                feed.Status("error", ex.Message);
            }

            // A missed confirmation waits for the user (each attempt makes the charger ask again).
            _connectNow = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var wait = waitForUser ? Task.Delay(Timeout.Infinite, stoppingToken) : Task.Delay(RetryDelay, stoppingToken);
            try { await Task.WhenAny(wait, _connectNow.Task.WaitAsync(stoppingToken)); }
            catch (OperationCanceledException) { break; }
        }
    }

    /// <summary>One connection, until it drops. True = stopped for a missed confirmation.</summary>
    private async Task<bool> RunAsync(string token, CancellationToken stoppingToken)
    {
        var o = options.Value;
        var adapterPath = $"/org/bluez/{o.Adapter}";
        using var connection = new DBusConnection(DBusAddress.System!);
        await connection.ConnectAsync();

        feed.Status("searching");
        var device = await FindAsync(connection, adapterPath, o.DeviceMac, stoppingToken);
        feed.Status("connecting", device: device.Name ?? device.Address);

        using var lost = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        using var deviceWatch = await BlueZGatt.WatchPropertiesAsync(connection, device.Path, props =>
        {
            if (props.TryGetValue("Connected", out var c) && !BlueZGatt.Unwrap(c).GetBool()) lost.Cancel();
        });

        try
        {
            try { await BlueZGatt.CallAsync(connection, device.Path, "org.bluez.Device1", "Connect"); }
            catch (DBusErrorReplyException ex) when (ex.ErrorName is "org.bluez.Error.AlreadyConnected" or "org.bluez.Error.InProgress") { }
            await WaitServicesAsync(connection, device.Path, lost.Token);

            var chars = await BlueZGatt.FindCharacteristicsAsync(connection, device.Path, NotifyUuid, WriteUuid);
            if (!chars.TryGetValue(NotifyUuid, out var notifyPath) || !chars.TryGetValue(WriteUuid, out var writePath))
                throw new InvalidOperationException("the charger has no Anker characteristics (is it an A2345?)");

            // Frames to write go through one queue: notifications must not write concurrently.
            var outgoing = Channel.CreateUnbounded<byte[]>();
            var session = new AnkerSession(token, o.Region, logger);
            var lastData = DateTimeOffset.UtcNow;
            var missed = false;
            DateTimeOffset? pairingUntil = null;

            session.ConfirmationRequired += window =>
            {
                pairingUntil = DateTimeOffset.UtcNow.AddSeconds(window + 5);
                logger.LogInformation("CHARGER: confirm Falcon on the charger (press the knob) within {Seconds} s", window);
                feed.Status("pairing", null, pairingUntil);
            };
            session.AuthorizedNow += () =>
            {
                pairingUntil = null;
                _session = session;
                _outgoing = outgoing.Writer;
                logger.LogInformation("CHARGER: connected to {Device}", device.Name ?? device.Address);
            };
            session.Telemetry += ports =>
            {
                lastData = DateTimeOffset.UtcNow;
                feed.Ports(ports, this);
            };
            session.Settings += feed.Settings;
            session.Devices += feed.Devices;

            using var valueWatch = await BlueZGatt.WatchPropertiesAsync(connection, notifyPath, props =>
            {
                if (!props.TryGetValue("Value", out var v)) return;
                try
                {
                    var frame = AnkerFrame.Parse(BlueZGatt.Unwrap(v).GetArray<byte>());
                    if (frame is null) return;
                    foreach (var reply in session.OnFrame(frame)) outgoing.Writer.TryWrite(reply);
                }
                catch (Exception ex)
                {
                    logger.LogWarning("CHARGER: {Message}", ex.Message);
                    feed.Status("error", ex.Message);
                    lost.Cancel();
                }
            });
            await BlueZGatt.CallAsync(connection, notifyPath, "org.bluez.GattCharacteristic1", "StartNotify");

            outgoing.Writer.TryWrite(session.Start());
            var writer = Task.Run(async () =>
            {
                await foreach (var frame in outgoing.Reader.ReadAllAsync(lost.Token))
                    await BlueZGatt.WriteAsync(connection, writePath, frame);
            }, lost.Token);

            // Keep-alive every 10 s; watch for silence and for a missed confirmation.
            using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
            while (await timer.WaitForNextTickAsync(lost.Token))
            {
                if (writer.IsFaulted) throw writer.Exception!.InnerException ?? writer.Exception;
                if (session.Authorized)
                {
                    await RefreshAsync(session, outgoing.Writer);
                    if (DateTimeOffset.UtcNow - lastData > SilenceLimit)
                        throw new TimeoutException("no data from the charger for a minute");
                }
                else if (pairingUntil is { } until && DateTimeOffset.UtcNow > until)
                {
                    missed = true;
                    feed.Status("pairing", "missed");
                    break;
                }
                else if (pairingUntil is null && DateTimeOffset.UtcNow - lastData > SilenceLimit)
                {
                    throw new TimeoutException("the charger did not answer the negotiation");
                }
            }
            return missed;
        }
        catch (OperationCanceledException) when (!stoppingToken.IsCancellationRequested)
        {
            throw new InvalidOperationException("Bluetooth connection lost");
        }
        finally
        {
            _session = null;
            _outgoing = null;
            feed.Finish();
            try { await BlueZGatt.CallAsync(connection, device.Path, "org.bluez.Device1", "Disconnect"); }
            catch (Exception) { /* already gone */ }
            if (feed.Snapshot.Status is "online" or "connecting") feed.Status("searching");
        }
    }

    private async Task<BlueZGatt.DeviceInfo> FindAsync(DBusConnection connection, string adapterPath, string mac, CancellationToken token)
    {
        bool Match(BlueZGatt.DeviceInfo d) => string.IsNullOrWhiteSpace(mac)
            ? d.Name?.StartsWith("A2345_", StringComparison.Ordinal) == true
            : string.Equals(d.Address, mac.Trim(), StringComparison.OrdinalIgnoreCase);

        if ((await BlueZGatt.GetDevicesAsync(connection, adapterPath)).FirstOrDefault(Match) is { } known) return known;

        await BlueZGatt.SetLeFilterAsync(connection, adapterPath);
        try { await BlueZGatt.CallAsync(connection, adapterPath, "org.bluez.Adapter1", "StartDiscovery"); }
        catch (DBusErrorReplyException ex) when (ex.ErrorName == "org.bluez.Error.InProgress") { }
        try
        {
            for (var i = 0; i < 30; i++)
            {
                await Task.Delay(TimeSpan.FromSeconds(2), token);
                if ((await BlueZGatt.GetDevicesAsync(connection, adapterPath)).FirstOrDefault(Match) is { } d) return d;
            }
        }
        finally
        {
            // Our scan session only; BlueZ keeps scanning for AIR_MONITOR if it scans too.
            try { await BlueZGatt.CallAsync(connection, adapterPath, "org.bluez.Adapter1", "StopDiscovery"); }
            catch (Exception) { /* not scanning */ }
        }
        throw new InvalidOperationException("charger not found over Bluetooth (close the Anker app on the phone, bring it closer)");
    }

    private static async Task WaitServicesAsync(DBusConnection connection, string devicePath, CancellationToken token)
    {
        for (var i = 0; i < 60; i++)
        {
            if (BlueZGatt.Unwrap(await BlueZGatt.GetAsync(connection, devicePath, "org.bluez.Device1", "ServicesResolved")).GetBool()) return;
            await Task.Delay(500, token);
        }
        throw new TimeoutException("the charger's services did not appear");
    }

    /// <summary>Falcon's client token: made once, kept in the data folder (the charger remembers it).</summary>
    private string ClientToken()
    {
        var file = Path.Combine(paths.DataDirectory, "charger-client-token");
        try
        {
            if (File.Exists(file) && File.ReadAllText(file).Trim() is { Length: 36 } saved) return saved;
            var token = Guid.NewGuid().ToString();
            File.WriteAllText(file, token);
            return token;
        }
        catch (IOException ex)
        {
            logger.LogWarning("CHARGER: cannot keep the client token ({Message}); the charger will ask again after a restart", ex.Message);
            return Guid.NewGuid().ToString();
        }
    }

}
