using System.Globalization;
using Falcon.Infrastructure;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Modules.Charger;

/// <summary>The commands a charger takes: the real one (Bluetooth) or the demo. False = not connected.</summary>
public interface IChargerLink
{
    bool SetPort(string port, bool on);
    bool SetTimer(string port, int seconds);
    bool SetSchedule(string port, AnkerTime turnOn, AnkerTime turnOff);

    /// <summary>The USB-C ports served first, e.g. "C1", "C3"; switches to the priority mode.</summary>
    bool SetPriority(IReadOnlyList<string> ports);

    /// <summary>One of <see cref="AnkerSession.Settable"/>.</summary>
    bool SetOption(string name, int value);
    bool SetScreenHours(AnkerHours hours);

    /// <summary>The page's CONNECT: stop waiting and try now.</summary>
    void ConnectNow();
}

/// <summary>
/// Where everything the charger says ends up: the state for the page (pushed to the browsers),
/// the history, and the rules "switch off / tell me when it is charged".
/// </summary>
public sealed class ChargerFeed(
    ChargerState state,
    ChargerRecorder recorder,
    ChargeWatcher watcher,
    IHubContext<ChargerHub> hub,
    IServiceProvider services,
    ILogger<ChargerFeed> logger)
{
    public ChargerSnapshot Snapshot => state.Snapshot;

    public void Status(string status, string? message = null, DateTimeOffset? pairingUntil = null, string? device = null) =>
        Publish(state.SetStatus(status, message, pairingUntil, device));

    public void Ports(IReadOnlyList<AnkerPort> ports, IChargerLink link)
    {
        recorder.Add(ports);
        foreach (var (port, rule) in watcher.Add(ports, DateTimeOffset.UtcNow)) Charged(port, rule, link);
        Publish(state.SetPorts(ports));
    }

    public void Settings(AnkerSettings settings)
    {
        var before = state.Snapshot.Faults;
        var snapshot = state.SetSettings(settings);
        foreach (var fault in snapshot.Faults.Except(before)) logger.LogWarning("CHARGER: fault reported: {Fault}", fault);
        Publish(snapshot);
    }

    public void Devices(IReadOnlyList<AnkerDevice?> devices)
    {
        if (state.SetDevices(devices) is { } changed) Publish(changed);
    }

    /// <summary>The rules changed on the page.</summary>
    public void RulesChanged() => Publish(state.SetRules(watcher.Rules));

    /// <summary>The connection ended.</summary>
    public void Finish() => recorder.Finish();

    private void Charged(string port, ChargeRule rule, IChargerLink link)
    {
        var off = rule.Mode == "off" && link.SetPort(port, false);
        state.SetCharged(port, off);
        var name = port == "A" ? "A1+A2" : port;
        logger.LogInformation("CHARGER: {Port} is charged (under {Watts} W for {Minutes} min){Off}",
            name, rule.Watts.ToString(CultureInfo.InvariantCulture), rule.Minutes, off ? ", switched off" : "");
        if (rule.UserId is { } user && services.GetService<IUserNotifier>() is { } notifier)
        {
            _ = notifier.NotifyAsync(user, lang => lang == "ru"
                ? ("CHARGER", off ? $"{name}: зарядилось, порт выключен" : $"{name}: зарядилось")
                : ("CHARGER", off ? $"{name}: charged, port switched off" : $"{name}: charged"),
                "charger", $"falcon-charger-{port}");
        }
    }

    private void Publish(ChargerSnapshot snapshot) => _ = hub.Clients.All.SendAsync("state", snapshot);
}
