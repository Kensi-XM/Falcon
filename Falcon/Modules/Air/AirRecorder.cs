using Falcon.Infrastructure.History;
using Microsoft.Extensions.Options;

namespace Falcon.Modules.Air;

/// <summary>
/// Keeps the air readings for good: every 5 minutes the averages of the last 5 minutes (looked
/// at every 30 s). Works the same for the real sensor and the demo. While the sensor is offline
/// nothing is written - the chart shows a gap, not an old value.
/// </summary>
public sealed class AirRecorder(AirState state, HistoryStore store, IOptions<AirOptions> options) : BackgroundService
{
    private const int Step = 300;

    public static readonly HistorySeries Series = new("air", Step,
    [
        new("co2", 1), new("pm25", 10), new("pm10", 10), new("temperature", 100), new("humidity", 100),
    ]);

    private readonly double[] _sums = new double[5];
    private readonly int[] _counts = new int[5];
    private long _window;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken)) Sample();
        }
        catch (OperationCanceledException) { /* shutdown */ }
        Close(); // the unfinished 5 minutes
    }

    private void Sample()
    {
        var now = DateTimeOffset.UtcNow;
        var window = now.ToUnixTimeSeconds() / Step * Step;
        if (window != _window) Close();
        _window = window;

        if (state.Latest is not { } r || now - r.Time > TimeSpan.FromSeconds(options.Value.StaleAfterSeconds)) return;
        double?[] values = [r.Co2, r.Pm25, r.Pm10, r.Temperature, r.Humidity];
        for (var i = 0; i < values.Length; i++)
        {
            if (values[i] is not { } v) continue;
            _sums[i] += v;
            _counts[i]++;
        }
    }

    private void Close()
    {
        if (_counts.Any(c => c > 0))
            store.Add(Series, _window, Step, _sums.Select((s, i) => _counts[i] > 0 ? s / _counts[i] : (double?)null).ToList());
        Array.Clear(_sums);
        Array.Clear(_counts);
    }
}
