using Falcon.Data;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Infrastructure.Storage;

/// <summary>
/// Hourly housekeeping: removes uploads that were never finished and chat attachments
/// that were uploaded but never sent (older than a day), so they don't fill the disk.
/// </summary>
public sealed class FileCleanupService(IServiceScopeFactory scopes, FileStorage storage, ILogger<FileCleanupService> logger)
    : BackgroundService
{
    private static readonly TimeSpan MaxAge = TimeSpan.FromHours(24);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromHours(1));
        try
        {
            do
            {
                try
                {
                    await CleanAsync(stoppingToken);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    logger.LogWarning(ex, "File cleanup failed");
                }
            }
            while (await timer.WaitForNextTickAsync(stoppingToken));
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }

    private async Task CleanAsync(CancellationToken ct)
    {
        using var scope = scopes.CreateScope();
        var db = scope.ServiceProvider.GetRequiredService<FalconDbContext>();
        var cutoff = DateTime.UtcNow - MaxAge;

        var stale = (await db.Files
                .Where(f => f.CreatedUtc < cutoff &&
                            (f.Status == FileStatus.Uploading ||
                             (f.Scope == FileScope.Chat && f.ChatMessageId == null)))
                .ToListAsync(ct))
            // A big upload over Tor can run longer than a day: unfinished ones count from their
            // last received chunk, not from the start (else it is deleted while still uploading).
            .Where(f => f.Status != FileStatus.Uploading || LastChunkUtc(f) < cutoff)
            .ToList();
        if (stale.Count == 0) return;

        db.Files.RemoveRange(stale);
        await db.SaveChangesAsync(ct);
        foreach (var f in stale) storage.DeleteData(f.Id);

        logger.LogInformation("File cleanup: removed {Count} unfinished or unsent uploads", stale.Count);
    }

    private DateTime LastChunkUtc(FileEntry f)
    {
        var part = new FileInfo(storage.PartPathFor(f.Id));
        return part.Exists ? part.LastWriteTimeUtc : f.CreatedUtc;
    }
}
