using System.Text.Json;
using Falcon.Data;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Infrastructure.Storage;

/// <summary>What a music file says about itself (ID3 / MP4 / Vorbis tags). All optional.</summary>
/// <param name="Seconds">Length from the file header - known before anything is played.</param>
/// <param name="Cover">MIME type of the embedded cover picture (saved next to the file), or null.</param>
public record AudioInfo(string? Title, string? Artist, string? Album, string? Composer, int? Year, double? Seconds, string? Cover);

/// <summary>
/// Reads tags and the cover of an uploaded audio file with TagLib# (MP3, M4A/AAC, FLAC, OGG/Opus,
/// WAV, WMA...). Done on the server once, right after the upload: the browser then knows title,
/// artist and length without downloading the file (it matters on Tor). The cover is stored as
/// "{id}.cover" and served by /api/chat/files/{id}/cover.
/// </summary>
public static class AudioTags
{
    private const long MaxCoverBytes = 2 * 1024 * 1024; // bigger embedded pictures are skipped
    private const int MaxText = 200;
    private static readonly string[] CoverTypes = ["image/jpeg", "image/png", "image/webp", "image/gif"];

    public static bool IsAudio(FileEntry f) => f.ContentType.StartsWith("audio/");

    /// <summary>Reads the tags into entry.MediaInfo (never throws: a broken file just has none).</summary>
    public static void Scan(FileEntry entry, FileStorage storage, ILogger? logger = null)
    {
        AudioInfo info;
        try
        {
            info = Read(storage.PathFor(entry.Id), entry.FileName, storage.CoverPathFor(entry.Id));
        }
        catch (Exception ex)
        {
            // Not really audio, an unknown format, a damaged header: no tags, the file still plays.
            logger?.LogDebug(ex, "No audio tags in {File}", entry.FileName);
            info = new AudioInfo(null, null, null, null, null, null, null);
        }
        entry.MediaInfo = JsonSerializer.Serialize(info, JsonSerializerOptions.Web);
    }

    public static AudioInfo? Parse(string? mediaInfo)
    {
        if (string.IsNullOrEmpty(mediaInfo)) return null;
        try { return JsonSerializer.Deserialize<AudioInfo>(mediaInfo, JsonSerializerOptions.Web); }
        catch (JsonException) { return null; }
    }

    private static AudioInfo Read(string path, string fileName, string coverPath)
    {
        // The stored file has no extension (its name is the id): tell TagLib the format through
        // a "taglib/<extension>" type taken from the original name.
        var ext = Path.GetExtension(fileName).TrimStart('.').ToLowerInvariant();
        using var file = TagLib.File.Create(new ReadOnlyFile(path, fileName), "taglib/" + ext, TagLib.ReadStyle.Average);
        var tag = file.Tag;

        string? cover = null;
        var picture = tag.Pictures?.FirstOrDefault(p => p.Type == TagLib.PictureType.FrontCover) ?? tag.Pictures?.FirstOrDefault();
        var pictureType = picture?.MimeType?.ToLowerInvariant().Replace("image/jpg", "image/jpeg");
        if (picture is { Data.Count: > 0 } && picture.Data.Count <= MaxCoverBytes && CoverTypes.Contains(pictureType))
        {
            File.WriteAllBytes(coverPath, picture.Data.Data);
            cover = pictureType;
        }

        var seconds = file.Properties?.Duration.TotalSeconds ?? 0;
        return new AudioInfo(
            Text(tag.Title),
            Text(tag.JoinedPerformers) ?? Text(tag.JoinedAlbumArtists),
            Text(tag.Album),
            Text(tag.JoinedComposers),
            tag.Year is > 0 and < 10000 ? (int)tag.Year : null,
            seconds is > 0 and < 1e6 ? Math.Round(seconds, 1) : null,
            cover);
    }

    private static string? Text(string? s)
    {
        s = s?.Trim();
        return string.IsNullOrEmpty(s) ? null : s.Length > MaxText ? s[..MaxText] : s;
    }

    /// <summary>TagLib reads through this (never writes - uploaded files are not changed).</summary>
    private sealed class ReadOnlyFile(string path, string name) : TagLib.File.IFileAbstraction
    {
        public string Name => name;
        public Stream ReadStream => File.OpenRead(path);
        public Stream WriteStream => throw new NotSupportedException();
        public void CloseStream(Stream stream) => stream.Dispose();
    }
}

/// <summary>
/// At startup: recognizes music that an older Falcon stored as an ordinary file or a video (.flac,
/// .ogg), then reads the tags of audio files that have none yet (once per file; MediaInfo != null
/// marks a file as done).
/// </summary>
public sealed class AudioScanService(IServiceScopeFactory scopes, FileStorage storage, ILogger<AudioScanService> logger)
    : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            using var scope = scopes.CreateScope();
            var db = scope.ServiceProvider.GetRequiredService<FalconDbContext>();
            var unknown = await db.Files
                .Where(f => f.Status == FileStatus.Ready && (f.ContentType == "application/octet-stream" || f.ContentType == "video/ogg"))
                .ToListAsync(stoppingToken);
            foreach (var f in unknown)
                if (FileStorage.ContentTypeFor(f.FileName) is var type && type.StartsWith("audio/"))
                    f.ContentType = type;
            await db.SaveChangesAsync(stoppingToken);

            var pending = await db.Files
                .Where(f => f.Status == FileStatus.Ready && f.MediaInfo == null && f.ContentType.StartsWith("audio/"))
                .ToListAsync(stoppingToken);
            foreach (var f in pending)
            {
                stoppingToken.ThrowIfCancellationRequested();
                AudioTags.Scan(f, storage, logger);
            }
            if (pending.Count > 0)
            {
                await db.SaveChangesAsync(stoppingToken);
                logger.LogInformation("Audio tags read for {Count} older files", pending.Count);
            }
        }
        catch (OperationCanceledException) { /* shutting down */ }
        catch (Exception ex) { logger.LogWarning(ex, "Reading audio tags of older files failed"); }
    }
}
