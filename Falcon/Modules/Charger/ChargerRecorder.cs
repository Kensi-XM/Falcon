using Falcon.Infrastructure.History;

namespace Falcon.Modules.Charger;

/// <summary>
/// Turns the live readings (one every 2-3 s) into history rows: the averages of every 10 seconds
/// while something is charging, and one row per 5 minutes of idling. So a charge is kept in
/// detail, while a charger that does nothing takes next to no space. No rows = not connected.
/// </summary>
public sealed class ChargerRecorder(HistoryStore store)
{
    private const int Step = 10;          // seconds per row while charging
    private const int IdleStep = 300;     // longest idle row
    private const double IdleWatts = 0.05;

    /// <summary>The power of every port and their total, in hundredths of a watt.</summary>
    public static readonly HistorySeries Series = new("charger", Step,
    [
        new("total", 100, Sum: true),
        new("c1", 100, Sum: true), new("c2", 100, Sum: true), new("c3", 100, Sum: true),
        new("c4", 100, Sum: true), new("a1", 100, Sum: true), new("a2", 100, Sum: true),
    ]);

    private readonly Lock _lock = new();
    private readonly double[] _sums = new double[6];
    private int _count;
    private long _window;       // start of the current 10 s
    private long _idleFrom;     // start of the current idle stretch
    private int _idleSeconds;   // its length so far, 0 = none

    /// <summary>A live reading: the ports in the order C1-C4, A1, A2.</summary>
    public void Add(IReadOnlyList<AnkerPort> ports) => Add(ports, DateTimeOffset.UtcNow.ToUnixTimeSeconds());

    public void Add(IReadOnlyList<AnkerPort> ports, long now)
    {
        lock (_lock)
        {
            var window = now / Step * Step;
            if (window != _window) CloseWindow();
            _window = window;
            for (var i = 0; i < _sums.Length; i++) _sums[i] += ports[i].Watts;
            _count++;
        }
    }

    /// <summary>The connection ended: keep what was measured so far.</summary>
    public void Finish()
    {
        lock (_lock)
        {
            CloseWindow();
            CloseIdle();
        }
    }

    private void CloseWindow()
    {
        if (_count == 0) return;
        var watts = _sums.Select(s => s / _count).ToArray();
        Array.Clear(_sums);
        _count = 0;

        if (watts.Any(w => w > IdleWatts))
        {
            CloseIdle();
            store.Add(Series, _window, Step, [watts.Sum(), .. watts]);
            return;
        }
        // Idle: grow the stretch; a hole in the readings or 5 minutes end it.
        if (_idleSeconds > 0 && _window != _idleFrom + _idleSeconds) CloseIdle();
        if (_idleSeconds == 0) _idleFrom = _window;
        _idleSeconds += Step;
        if (_idleSeconds >= IdleStep) CloseIdle();
    }

    private void CloseIdle()
    {
        if (_idleSeconds == 0) return;
        store.Add(Series, _idleFrom, _idleSeconds, new double?[] { 0, 0, 0, 0, 0, 0, 0 });
        _idleSeconds = 0;
    }
}
