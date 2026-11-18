using System.Buffers;
using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.AspNetCore.Server.Kestrel.Core.Features;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Infrastructure.Storage;

public record BeginUploadRequest(string Name, long Size, string Scope);
public record UploadStatus(Guid Id, long Received, int ChunkSize);
public record UploadConfig(long MaxFileSize, int ChunkSize, long? FreeSpace);

/// <summary>
/// Resumable chunked upload, shared by FILES and chat attachments:
///   1. POST /api/uploads              { name, size, scope }  -> { id, chunkSize }
///   2. PUT  /api/uploads/{id}?offset=N  raw bytes (one chunk, repeated until done)
///   3. POST /api/uploads/{id}/complete                       -> file info
/// If the connection drops, GET /api/uploads/{id} tells how many bytes arrived,
/// and the client continues from there instead of starting over.
/// </summary>
public static class UploadEndpoints
{
    private const int MaxActiveUploadsPerUser = 5;

    // Serializes "check free space + reserve": otherwise several parallel 4 GB uploads
    // would each see the same free space and together fill the disk.
    private static readonly SemaphoreSlim BeginLock = new(1, 1);

    public static void MapUploadEndpoints(this WebApplication app)
    {
        var uploads = app.MapGroup("/api/uploads").RequireAuthorization();

        // Limits for the client (to warn about too large files before uploading).
        uploads.MapGet("/config", (FileStorage storage) =>
            new UploadConfig(storage.Options.MaxFileSizeBytes, storage.Options.ChunkSizeBytes, storage.FreeSpace()));

        uploads.MapPost("/", BeginAsync);
        uploads.MapGet("/{id:guid}", StatusAsync);
        uploads.MapPut("/{id:guid}", PutChunkAsync);
        uploads.MapPost("/{id:guid}/complete", CompleteAsync);
        uploads.MapDelete("/{id:guid}", CancelAsync);
    }

    private static async Task<IResult> BeginAsync(BeginUploadRequest req, ClaimsPrincipal me, FalconDbContext db, FileStorage storage)
    {
        if (!Enum.TryParse<FileScope>(req.Scope, ignoreCase: true, out var scope) || !Enum.IsDefined(scope))
            return ApiErrors.Problem("InvalidScope", "Unknown upload target", StatusCodes.Status400BadRequest);
        if (!CanUpload(me, scope))
            return ApiErrors.Problem("AccessDenied", "No access to this section", StatusCodes.Status403Forbidden);
        if (req.Size < 0)
            return ApiErrors.Problem("InvalidSize", "Invalid file size", StatusCodes.Status400BadRequest);
        if (req.Size > storage.Options.MaxFileSizeBytes)
            return ApiErrors.Problem("FileTooLarge", $"File is larger than {storage.Options.MaxFileSizeMB} MB",
                StatusCodes.Status413PayloadTooLarge);

        var userId = me.UserId()!;

        await BeginLock.WaitAsync();
        try
        {
            var active = db.Files.Where(f => f.Status == FileStatus.Uploading);
            if (await active.CountAsync(f => f.OwnerId == userId) >= MaxActiveUploadsPerUser)
                return ApiErrors.Problem("TooManyUploads", $"At most {MaxActiveUploadsPerUser} uploads at the same time",
                    StatusCodes.Status429TooManyRequests);

            // Per-user quota: everything the user owns, finished or still uploading.
            var quota = storage.Options.UserQuotaBytes;
            if (quota > 0 && !me.IsInRole(FalconRoles.Admin))
            {
                var used = await db.Files.Where(f => f.OwnerId == userId).SumAsync(f => (long?)f.Size) ?? 0;
                if (used + req.Size > quota)
                    return ApiErrors.Problem("QuotaExceeded",
                        $"Your file space ({storage.Options.UserQuotaMB} MB) is full", StatusCodes.Status413PayloadTooLarge);
            }

            // Space still needed by uploads in progress (counted in full - errs on the safe side).
            var reserved = await active.SumAsync(f => (long?)f.Size) ?? 0;
            var free = storage.FreeSpace();
            if (free is not null && free.Value - reserved - req.Size < storage.Options.ReserveFreeSpaceBytes)
                return ApiErrors.Problem("NotEnoughSpace", "Not enough free disk space on the server",
                    StatusCodes.Status507InsufficientStorage);

            var name = FileStorage.CleanName(req.Name);
            var entry = new FileEntry
            {
                Id = Guid.NewGuid(),
                Scope = scope,
                Status = FileStatus.Uploading,
                OwnerId = userId,
                OwnerName = me.Identity?.Name ?? "",
                FileName = name,
                ContentType = FileStorage.ContentTypeFor(name),
                Size = req.Size,
                CreatedUtc = DateTime.UtcNow,
            };

            await File.WriteAllBytesAsync(storage.PartPathFor(entry.Id), []);
            db.Files.Add(entry);
            await db.SaveChangesAsync();

            return Results.Ok(new UploadStatus(entry.Id, 0, storage.Options.ChunkSizeBytes));
        }
        finally
        {
            BeginLock.Release();
        }
    }

    // How many bytes the server already has (used to resume after a dropped connection).
    private static async Task<IResult> StatusAsync(Guid id, ClaimsPrincipal me, FalconDbContext db, FileStorage storage)
    {
        var entry = await FindOwn(db, id, me);
        if (entry is null) return Results.NotFound();
        var received = entry.Status == FileStatus.Ready ? entry.Size : PartLength(storage, id);
        return Results.Ok(new UploadStatus(id, received, storage.Options.ChunkSizeBytes));
    }

    // One chunk of raw bytes appended at "offset".
    private static async Task<IResult> PutChunkAsync(Guid id, long offset, HttpRequest request, ClaimsPrincipal me,
        FalconDbContext db, FileStorage storage, CancellationToken ct)
    {
        // Kestrel's defaults don't fit chunks on a slow link:
        //  - requests over ~28 MB are refused (ChunkSizeMB may be larger) - we check the size ourselves below;
        //  - a body slower than 240 B/s is cut off, and Tor often stalls for a few seconds.
        //    Allow 50 B/s after a minute; a stuck chunk still ends and the client resumes.
        var http = request.HttpContext;
        if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } maxBody)
            maxBody.MaxRequestBodySize = storage.Options.ChunkSizeBytes + 64 * 1024;
        // HTTP/2 (HTTPS in the home network) allows only switching the rate check off - setting
        // a value throws NotSupportedException, and every chunk failed with 500.
        if (http.Features.Get<IHttpMinRequestBodyDataRateFeature>() is { } minRate)
            minRate.MinDataRate = HttpProtocol.IsHttp11(request.Protocol) || HttpProtocol.IsHttp10(request.Protocol)
                ? new MinDataRate(bytesPerSecond: 50, gracePeriod: TimeSpan.FromSeconds(60))
                : null;

        var entry = await FindOwn(db, id, me);
        if (entry is null) return Results.NotFound();
        if (entry.Status != FileStatus.Uploading)
            return ApiErrors.Problem("UploadFinished", "Upload already finished", StatusCodes.Status409Conflict);

        await using var file = new FileStream(storage.PartPathFor(id), FileMode.Open, FileAccess.Write,
            FileShare.None, bufferSize: 81920, useAsync: true);

        // The client and server disagree about the position: tell the client where to continue.
        if (file.Length != offset)
            return Results.Json(new { code = "OffsetMismatch", received = file.Length }, statusCode: StatusCodes.Status409Conflict);

        file.Seek(0, SeekOrigin.End);
        var limit = Math.Min(storage.Options.ChunkSizeBytes, entry.Size - offset);
        var buffer = ArrayPool<byte>.Shared.Rent(81920);
        long written = 0;
        try
        {
            int read;
            while ((read = await request.Body.ReadAsync(buffer.AsMemory(), ct)) > 0)
            {
                written += read;
                if (written > limit)
                {
                    file.SetLength(offset);
                    return ApiErrors.Problem("ChunkTooLarge", "Chunk is larger than allowed",
                        StatusCodes.Status413PayloadTooLarge);
                }
                await file.WriteAsync(buffer.AsMemory(0, read), ct);
            }
        }
        catch
        {
            // Connection dropped mid-chunk: throw the partial chunk away so the
            // file only ever contains whole chunks, then let the client retry.
            file.SetLength(offset);
            throw;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        return Results.Ok(new UploadStatus(id, offset + written, storage.Options.ChunkSizeBytes));
    }

    // voiceKbps: a voice message from a recorder app (the browser could not record, e.g. Tor
    // Browser) - make it small: Opus at that bitrate (VoiceCompressor; nothing happens without ffmpeg).
    private static async Task<IResult> CompleteAsync(Guid id, int? voiceKbps, ClaimsPrincipal me, FalconDbContext db,
        FileStorage storage, VoiceCompressor voices)
    {
        var entry = await FindOwn(db, id, me);
        if (entry is null) return Results.NotFound();
        if (entry.Status == FileStatus.Ready) return Results.Ok(FileDto.From(entry, me));

        var received = PartLength(storage, id);
        if (received != entry.Size)
            return Results.Json(new { code = "Incomplete", received }, statusCode: StatusCodes.Status409Conflict);

        File.Move(storage.PartPathFor(id), storage.PathFor(id), overwrite: true);
        entry.Status = FileStatus.Ready;
        entry.CreatedUtc = DateTime.UtcNow;
        if (voiceKbps is int kbps && entry.Scope == FileScope.Chat && entry.FileName.StartsWith("voice-") && AudioTags.IsAudio(entry))
            await voices.CompressAsync(entry, storage, kbps);
        // Music: title, artist, cover, length - read once now (only the header is parsed).
        if (AudioTags.IsAudio(entry)) AudioTags.Scan(entry, storage);
        await db.SaveChangesAsync();

        return Results.Ok(FileDto.From(entry, me));
    }

    // Cancel an unfinished upload.
    private static async Task<IResult> CancelAsync(Guid id, ClaimsPrincipal me, FalconDbContext db, FileStorage storage)
    {
        var entry = await FindOwn(db, id, me);
        if (entry is null) return Results.NotFound();
        if (entry.Status != FileStatus.Uploading)
            return ApiErrors.Problem("UploadFinished", "Upload already finished", StatusCodes.Status409Conflict);

        db.Files.Remove(entry);
        await db.SaveChangesAsync();
        storage.DeleteData(id);
        return Results.NoContent();
    }

    /// <summary>FILES folders need the FILES permission, chat attachments the CHAT permission.</summary>
    private static bool CanUpload(ClaimsPrincipal me, FileScope scope)
    {
        var moduleId = scope == FileScope.Chat ? "chat" : "files";
        var module = FalconModules.All.FirstOrDefault(m => m.Id == moduleId);
        return module is not null && FalconModules.CanAccess(me, module);
    }

    private static async Task<FileEntry?> FindOwn(FalconDbContext db, Guid id, ClaimsPrincipal me)
    {
        var entry = await db.Files.FindAsync(id);
        return entry is not null && entry.OwnerId == me.UserId() ? entry : null;
    }

    private static long PartLength(FileStorage storage, Guid id)
    {
        var part = new FileInfo(storage.PartPathFor(id));
        return part.Exists ? part.Length : 0;
    }
}
