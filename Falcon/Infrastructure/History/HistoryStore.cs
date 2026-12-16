using System.Collections.Concurrent;
using System.IO.Compression;
using System.Text.Json;
using Falcon.Infrastructure.Storage;
using Microsoft.Data.Sqlite;

namespace Falcon.Infrastructure.History;

/// <summary>One measured value of a series. Stored as a whole number: value x Scale.</summary>
/// <param name="Sum">Also report value x hours (power in W -> energy in Wh).</param>
public sealed record HistoryColumn(string Name, int Scale, bool Sum = false);

/// <summary>A table of measurements: one row = the averages over some seconds.</summary>
public sealed record HistorySeries(string Table, int StepSeconds, IReadOnlyList<HistoryColumn> Columns);

/// <summary>The average of one value over a range, its extremes and (for power) the energy.</summary>
public sealed record HistorySummary(double? Avg, double? Min, double? Max, double? Sum);

/// <summary>Points: [time (unix seconds), value of column 1, column 2, ...]; null = nothing measured.</summary>
public sealed record HistoryRange(long From, long To, int Bucket, IReadOnlyList<double?[]> Points,
    IReadOnlyDictionary<string, HistorySummary> Summary);

public sealed record HistoryDay(string Day, IReadOnlyDictionary<string, HistorySummary> Values);

/// <summary>
/// Measurements kept for good (CHARGER, AIR_MONITOR): history.db in the data folder, apart from
/// falcon.db, so years of readings neither slow down nor bloat the database of users and chat.
/// Deleting the file only forgets the charts.
///
/// Rows are collected in memory and written once a minute (an SD card does not like a write
/// every few seconds) and at shutdown; reading writes the waiting rows first. A power cut
/// loses a minute at most.
/// </summary>
public sealed class HistoryStore : BackgroundService
{
    private const int MaxPending = 20_000; // the disk is full or gone: do not eat the memory too

    private readonly string _file;
    private readonly string _connectionString;
    private readonly ILogger<HistoryStore> _logger;
    private readonly Lock _lock = new();      // _pending
    private readonly Lock _writeLock = new(); // one writer at a time, rows in order
    private readonly HashSet<string> _created = [];
    private List<(HistorySeries Series, long Time, int Seconds, long?[] Values)> _pending = [];

    public HistoryStore(FalconPaths paths, ILogger<HistoryStore> logger)
    {
        _file = Path.Combine(paths.DataDirectory, "history.db");
        _connectionString = new SqliteConnectionStringBuilder { DataSource = _file }.ToString();
        _logger = logger;
    }

    /// <summary>Size of the file on disk, for the page.</summary>
    public long SizeBytes => new[] { _file, _file + "-wal" }.Sum(f => File.Exists(f) ? new FileInfo(f).Length : 0);

    /// <summary>Remembers a row: the averages of <paramref name="seconds"/> seconds from <paramref name="time"/>.</summary>
    public void Add(HistorySeries series, long time, int seconds, IReadOnlyList<double?> values)
    {
        var scaled = new long?[series.Columns.Count];
        for (var i = 0; i < scaled.Length; i++)
            scaled[i] = values[i] is { } v ? (long)Math.Round(v * series.Columns[i].Scale) : null;
        lock (_lock)
        {
            if (_pending.Count < MaxPending) _pending.Add((series, time, seconds, scaled));
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken)) TryFlush();
        }
        catch (OperationCanceledException) { /* shutdown: StopAsync writes the rest */ }
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        TryFlush();
    }

    private void TryFlush()
    {
        try { Flush(); }
        catch (Exception ex) when (ex is SqliteException or IOException)
        {
            _logger.LogWarning("HISTORY: could not write measurements ({Message}); trying again in a minute", ex.Message);
        }
    }

    private void Flush()
    {
        lock (_writeLock)
        {
            List<(HistorySeries Series, long Time, int Seconds, long?[] Values)> rows;
            lock (_lock)
            {
                if (_pending.Count == 0) return;
                rows = _pending;
                _pending = [];
            }
            try
            {
                using var connection = Open();
                foreach (var series in rows.Select(r => r.Series).Distinct()) Create(connection, series);
                using var transaction = connection.BeginTransaction();
                foreach (var group in rows.GroupBy(r => r.Series)) Insert(connection, transaction, group.Key, group);
                transaction.Commit();
            }
            catch
            {
                lock (_lock) _pending.InsertRange(0, rows);
                throw;
            }
        }
    }

    private static void Insert(SqliteConnection connection, SqliteTransaction transaction, HistorySeries series,
        IEnumerable<(HistorySeries Series, long Time, int Seconds, long?[] Values)> rows)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = $"INSERT OR REPLACE INTO {series.Table} (t, s, {Names(series)}) " +
                              $"VALUES ($t, $s, {string.Join(", ", series.Columns.Select((_, i) => $"$v{i}"))})";
        var t = command.Parameters.Add("$t", SqliteType.Integer);
        var s = command.Parameters.Add("$s", SqliteType.Integer);
        var v = series.Columns.Select((_, i) => command.Parameters.Add($"$v{i}", SqliteType.Integer)).ToArray();
        foreach (var row in rows)
        {
            t.Value = row.Time;
            s.Value = row.Seconds;
            for (var i = 0; i < v.Length; i++) v[i].Value = row.Values[i] is { } x ? x : DBNull.Value;
            command.ExecuteNonQuery();
        }
    }

    // ---------- reading ----------

    /// <summary>The range cut into buckets, plus the totals of the whole range.</summary>
    public HistoryRange Read(HistorySeries series, long from, long to, int bucket)
    {
        TryFlush();
        using var connection = Open();
        Create(connection, series);
        var count = (int)((to - from + bucket - 1) / bucket);
        var columns = series.Columns.Count;
        var sums = new double[count, columns];
        var weights = new double[count, columns];

        // A row may be longer than a bucket (an idle charger: one row for 5 minutes), so each
        // row is spread over the buckets it covers. Long ranges are added up by SQLite first.
        var grouped = bucket >= 900;
        using (var command = connection.CreateCommand())
        {
            command.CommandText = grouped
                ? $"SELECT $from + ((t - $from) / $bucket) * $bucket, 0, {string.Join(", ", series.Columns.Select(c => $"SUM({c.Name} * s), SUM(CASE WHEN {c.Name} IS NOT NULL THEN s END)"))} " +
                  $"FROM {series.Table} WHERE t >= $from AND t < $to GROUP BY 1"
                : $"SELECT t, s, {Names(series)} FROM {series.Table} WHERE t > $from - 3600 AND t < $to";
            command.Parameters.AddWithValue("$from", from);
            command.Parameters.AddWithValue("$to", to);
            if (grouped) command.Parameters.AddWithValue("$bucket", bucket);
            using var reader = command.ExecuteReader();
            while (reader.Read())
            {
                var time = reader.GetInt64(0);
                if (grouped)
                {
                    var index = (int)((time - from) / bucket);
                    for (var c = 0; c < columns; c++)
                    {
                        if (reader.IsDBNull(2 + c * 2)) continue;
                        sums[index, c] = reader.GetDouble(2 + c * 2);
                        weights[index, c] = reader.GetDouble(3 + c * 2);
                    }
                    continue;
                }
                var start = Math.Max(time, from);
                var end = Math.Min(time + reader.GetInt64(1), to);
                while (start < end)
                {
                    var index = (int)((start - from) / bucket);
                    var stop = Math.Min(end, from + (index + 1L) * bucket);
                    for (var c = 0; c < columns; c++)
                    {
                        if (reader.IsDBNull(2 + c)) continue;
                        sums[index, c] += (double)reader.GetInt64(2 + c) * (stop - start);
                        weights[index, c] += stop - start;
                    }
                    start = stop;
                }
            }
        }

        var points = new List<double?[]>(count);
        for (var i = 0; i < count; i++)
        {
            var point = new double?[columns + 1];
            point[0] = from + (long)i * bucket;
            for (var c = 0; c < columns; c++)
                if (weights[i, c] > 0) point[c + 1] = Math.Round(sums[i, c] / weights[i, c] / series.Columns[c].Scale, 2);
            points.Add(point);
        }
        return new HistoryRange(from, to, bucket, points, Summarize(connection, series, from, to));
    }

    /// <summary>The totals of every day that has measurements; days begin at midnight of the zone.</summary>
    public IReadOnlyList<HistoryDay> Days(HistorySeries series, int year, int month, TimeZoneInfo zone)
    {
        TryFlush();
        using var connection = Open();
        Create(connection, series);
        var days = new List<HistoryDay>();
        for (var day = new DateOnly(year, month, 1); day.Month == month; day = day.AddDays(1))
        {
            var values = Summarize(connection, series, Midnight(day, zone), Midnight(day.AddDays(1), zone));
            if (values.Values.Any(v => v.Avg is not null)) days.Add(new HistoryDay(day.ToString("yyyy-MM-dd"), values));
        }
        return days;
    }

    /// <summary>Time of the first measurement, or null when there is none yet.</summary>
    public long? First(HistorySeries series)
    {
        TryFlush();
        using var connection = Open();
        Create(connection, series);
        using var command = connection.CreateCommand();
        command.CommandText = $"SELECT MIN(t) FROM {series.Table}";
        return command.ExecuteScalar() is long t ? t : null;
    }

    // The past does not change: the totals of a finished period are added up once (a month of the
    // charger is some 250 000 rows, and the calendar asks for 31 days every time it is opened).
    private readonly ConcurrentDictionary<(string Table, long From, long To), Dictionary<string, HistorySummary>> _finished = new();

    private Dictionary<string, HistorySummary> Summarize(SqliteConnection connection, HistorySeries series, long from, long to)
    {
        var key = (series.Table, from, to);
        if (_finished.TryGetValue(key, out var known)) return known;
        var summary = AddUp(connection, series, from, to);
        if (to < DateTimeOffset.UtcNow.ToUnixTimeSeconds() - 3600) // everything measured then is written by now
        {
            if (_finished.Count > 5000) _finished.Clear();
            _finished[key] = summary;
        }
        return summary;
    }

    private static Dictionary<string, HistorySummary> AddUp(SqliteConnection connection, HistorySeries series, long from, long to)
    {
        using var command = connection.CreateCommand();
        command.CommandText = $"SELECT {string.Join(", ", series.Columns.Select(c =>
            $"SUM({c.Name} * s), SUM(CASE WHEN {c.Name} IS NOT NULL THEN s END), MIN({c.Name}), MAX({c.Name})"))} " +
            $"FROM {series.Table} WHERE t >= $from AND t < $to";
        command.Parameters.AddWithValue("$from", from);
        command.Parameters.AddWithValue("$to", to);
        using var reader = command.ExecuteReader();
        reader.Read();
        var result = new Dictionary<string, HistorySummary>();
        for (var i = 0; i < series.Columns.Count; i++)
        {
            var (column, at) = (series.Columns[i], i * 4);
            if (reader.IsDBNull(at)) { result[column.Name] = new HistorySummary(null, null, null, null); continue; }
            double sum = reader.GetDouble(at), seconds = reader.GetDouble(at + 1), scale = column.Scale;
            result[column.Name] = new HistorySummary(
                Math.Round(sum / seconds / scale, 2),
                Math.Round(reader.GetDouble(at + 2) / scale, 2),
                Math.Round(reader.GetDouble(at + 3) / scale, 2),
                column.Sum ? Math.Round(sum / scale / 3600, 2) : null);
        }
        return result;
    }

    private static long Midnight(DateOnly day, TimeZoneInfo zone)
    {
        var local = day.ToDateTime(TimeOnly.MinValue);
        // A few zones change their clocks at midnight: that day begins an hour later.
        if (zone.IsInvalidTime(local)) local = local.AddHours(1);
        return new DateTimeOffset(local, zone.GetUtcOffset(local)).ToUnixTimeSeconds();
    }

    // ---------- the file ----------

    private SqliteConnection Open()
    {
        var connection = new SqliteConnection(_connectionString);
        connection.Open();
        using var command = connection.CreateCommand();
        // WAL: reading a chart does not block writing. NORMAL: fewer flushes to the SD card.
        command.CommandText = "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;";
        command.ExecuteNonQuery();
        return connection;
    }

    // Table and column names come from the series defined in code, never from a request.
    private void Create(SqliteConnection connection, HistorySeries series)
    {
        lock (_created)
        {
            if (_created.Contains(series.Table)) return;
            using var command = connection.CreateCommand();
            // t = start (unix seconds), s = how many seconds the row covers.
            command.CommandText = $"CREATE TABLE IF NOT EXISTS {series.Table} (t INTEGER PRIMARY KEY, s INTEGER NOT NULL, " +
                                  $"{string.Join(", ", series.Columns.Select(c => $"{c.Name} INTEGER"))})";
            command.ExecuteNonQuery();
            _created.Add(series.Table);
        }
    }

    private static string Names(HistorySeries series) => string.Join(", ", series.Columns.Select(c => c.Name));
}

public static class HistoryEndpoints
{
    private const int MaxRangeSeconds = 32 * 86400; // a month, with the hour of a clock change
    private const int MaxPoints = 1500;

    /// <summary>
    /// GET .../history/range?from=&amp;to=&amp;bucket= (unix seconds) and
    /// GET .../history/days?month=2026-12&amp;tz=Europe/Berlin for a module's series.
    /// </summary>
    public static void MapHistory(this RouteGroupBuilder api, HistorySeries series)
    {
        api.MapGet("/history/range", (long from, long to, int bucket, HttpContext http, HistoryStore store) =>
        {
            if (from < 0 || to <= from || to - from > MaxRangeSeconds)
                return Results.Problem("Bad range", statusCode: StatusCodes.Status400BadRequest);
            var smallest = Math.Max(series.StepSeconds, (int)((to - from + MaxPoints - 1) / MaxPoints));
            return Compressed(http, store.Read(series, from, to, Math.Clamp(bucket, smallest, 86400)));
        });

        api.MapGet("/history/days", (string month, string? tz, HttpContext http, HistoryStore store) =>
        {
            if (!DateOnly.TryParseExact(month + "-01", "yyyy-MM-dd", out var first) || first.Year is < 2000 or > 2200)
                return Results.Problem("Bad month", statusCode: StatusCodes.Status400BadRequest);
            if (string.IsNullOrEmpty(tz) || !TimeZoneInfo.TryFindSystemTimeZoneById(tz, out var zone)) zone = TimeZoneInfo.Local;
            return Compressed(http, new
            {
                days = store.Days(series, first.Year, first.Month, zone),
                first = store.First(series),
                sizeBytes = store.SizeBytes,
            });
        });
    }

    // Rows of numbers shrink several times over, which counts over Tor. Falcon does not compress other
    // answers: next to secrets that can leak them (BREACH); here there are only measurements.
    private static IResult Compressed(HttpContext http, object value)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(value, JsonSerializerOptions.Web);
        http.Response.Headers.Vary = "Accept-Encoding";
        if (!http.Request.Headers.AcceptEncoding.ToString().Contains("gzip", StringComparison.OrdinalIgnoreCase))
            return Results.Bytes(json, "application/json; charset=utf-8");
        using var packed = new MemoryStream();
        using (var gzip = new GZipStream(packed, CompressionLevel.Fastest)) gzip.Write(json);
        http.Response.Headers.ContentEncoding = "gzip";
        return Results.Bytes(packed.ToArray(), "application/json; charset=utf-8");
    }
}
