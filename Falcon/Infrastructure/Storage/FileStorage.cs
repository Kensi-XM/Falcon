using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure.Auth;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;

namespace Falcon.Infrastructure.Storage;

/// <summary>Resolved application folders (set once in Program.cs).</summary>
public sealed record FalconPaths(string DataDirectory);

/// <summary>Settings from the "Files" section of appsettings.json.</summary>
public sealed class FilesOptions
{
    public const string Section = "Files";

    /// <summary>
    /// Folder for uploaded files. Empty = "{DataDirectory}/files".
    /// Can point to an external disk, e.g. /mnt/usb/falcon-files.
    /// </summary>
    public string StoragePath { get; set; } = "";

    /// <summary>Largest allowed file (default 4 GB).</summary>
    public int MaxFileSizeMB { get; set; } = 4096;

    /// <summary>Size of one upload request. Small chunks survive Tor circuit drops and the Cloudflare 100 MB limit.</summary>
    public int ChunkSizeMB { get; set; } = 8;

    /// <summary>Uploads are refused when less than this much free disk space would remain.</summary>
    public int ReserveFreeSpaceMB { get; set; } = 200;

    /// <summary>
    /// Disk space one user may take with their files (personal, shared and chat together).
    /// 0 = no limit. Admins are not limited.
    /// </summary>
    public int UserQuotaMB { get; set; } = 0;

    public long MaxFileSizeBytes => (long)MaxFileSizeMB * 1024 * 1024;
    public int ChunkSizeBytes => ChunkSizeMB * 1024 * 1024;
    public long ReserveFreeSpaceBytes => (long)ReserveFreeSpaceMB * 1024 * 1024;
    public long UserQuotaBytes => (long)UserQuotaMB * 1024 * 1024;
}

/// <summary>File info sent to the browser.</summary>
public record FileDto(Guid Id, string Name, long Size, string ContentType, string Kind, string Owner, DateTime CreatedUtc, bool CanDelete)
{
    public static FileDto From(FileEntry f, ClaimsPrincipal me) => new(
        f.Id, f.FileName, f.Size, f.ContentType, FileStorage.KindOf(f.ContentType), f.OwnerName, f.CreatedUtc,
        CanDelete: f.OwnerId == me.UserId() || (f.Scope == FileScope.Shared && me.IsInRole(FalconRoles.Admin)));
}

public static class ClaimsPrincipalExtensions
{
    /// <summary>Identity user id of the logged-in user.</summary>
    public static string? UserId(this ClaimsPrincipal user) => user.FindFirstValue(ClaimTypes.NameIdentifier);
}

/// <summary>
/// Stores uploaded files on disk and serves them back. Used by the FILES module and chat attachments.
/// </summary>
public sealed class FileStorage
{
    // + voice messages from the chat: Chrome/Edge record WebM audio (saved as .weba - plain .webm
    // would be taken for a video), .opus is Opus in Ogg. Firefox records .oga, Safari .m4a (known).
    // + music .NET's own list does not know (.flac, .m4b) or takes for a video (.ogg; video is .ogv).
    private static readonly FileExtensionContentTypeProvider ContentTypes = new()
    {
        Mappings = { [".weba"] = "audio/webm", [".opus"] = "audio/ogg", [".ogg"] = "audio/ogg",
            [".flac"] = "audio/flac", [".m4b"] = "audio/mp4" },
    };

    // Only these types are shown inside the browser. Everything else (HTML, SVG, scripts...)
    // is always downloaded, otherwise an uploaded HTML file could run JavaScript on our site.
    private static readonly HashSet<string> InlineSafe =
    [
        "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
        "video/mp4", "video/webm", "video/ogg", "video/quicktime",
        "audio/mpeg", "audio/ogg", "audio/wav", "audio/webm", "audio/mp4", "audio/flac", "audio/aac",
        "text/plain",
    ];

    public FileStorage(IOptions<FilesOptions> options, FalconPaths paths)
    {
        Options = options.Value;
        Root = string.IsNullOrWhiteSpace(Options.StoragePath)
            ? Path.Combine(paths.DataDirectory, "files")
            : Path.GetFullPath(Options.StoragePath);
        Directory.CreateDirectory(Root);
    }

    public FilesOptions Options { get; }

    /// <summary>Absolute folder where files are stored.</summary>
    public string Root { get; }

    public string PathFor(Guid id) => Path.Combine(Root, id.ToString("N"));
    public string PartPathFor(Guid id) => PathFor(id) + ".part";
    /// <summary>Cover picture taken out of an audio file (AudioTags).</summary>
    public string CoverPathFor(Guid id) => PathFor(id) + ".cover";

    /// <summary>Free space on the disk that holds the storage folder (null if unknown).</summary>
    public long? FreeSpace()
    {
        try { return new DriveInfo(Root).AvailableFreeSpace; }
        catch (Exception ex) when (ex is IOException or ArgumentException or UnauthorizedAccessException) { return null; }
    }

    public static string ContentTypeFor(string fileName) =>
        ContentTypes.TryGetContentType(fileName, out var type) ? type : "application/octet-stream";

    /// <summary>image / video / audio / file - decides how the UI shows the file.</summary>
    public static string KindOf(string contentType) =>
        contentType.StartsWith("image/") && contentType != "image/svg+xml" ? "image"
        : contentType.StartsWith("video/") ? "video"
        : contentType.StartsWith("audio/") ? "audio"
        : "file";

    /// <summary>Removes any folder parts and control characters from a user-supplied name.</summary>
    public static string CleanName(string? name)
    {
        var clean = Path.GetFileName((name ?? "").Replace('\\', '/'));
        clean = new string(clean.Where(c => !char.IsControl(c)).ToArray()).Trim();
        if (clean is "" or "." or "..") clean = "file";
        if (clean.Length > 200)
        {
            // Shorten the name but keep a sane extension (.jpg, .mp4, ...).
            var ext = Path.GetExtension(clean);
            if (ext.Length > 20) ext = "";
            var stem = clean[..^ext.Length];
            clean = stem[..(200 - ext.Length)] + ext;
        }
        return clean;
    }

    /// <summary>
    /// Sends a file to the browser. Range requests are supported, so videos can be
    /// seeked and interrupted downloads can be resumed.
    /// </summary>
    public IResult Serve(HttpContext http, FileEntry entry, bool download)
    {
        var path = PathFor(entry.Id);
        if (entry.Status != FileStatus.Ready || !File.Exists(path))
            return Results.NotFound();

        var headers = http.Response.Headers;
        // The browser keeps a copy but must ask the server every time ("no-cache"), so access
        // is re-checked (important after logout on a shared device). Unchanged files are
        // answered with a tiny "304 Not Modified" instead of being sent again.
        headers.CacheControl = "private, no-cache";
        headers.ContentSecurityPolicy = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";
        var etag = new EntityTagHeaderValue($"\"{entry.Id:N}\"");
        var modified = new DateTimeOffset(entry.CreatedUtc, TimeSpan.Zero);

        if (!download && InlineSafe.Contains(entry.ContentType))
        {
            var disposition = new ContentDispositionHeaderValue("inline");
            disposition.SetHttpFileName(entry.FileName);
            headers.ContentDisposition = disposition.ToString();
            return Results.File(path, entry.ContentType, lastModified: modified, entityTag: etag, enableRangeProcessing: true);
        }

        return Results.File(path, "application/octet-stream", entry.FileName, modified, etag, enableRangeProcessing: true);
    }

    /// <summary>Deletes the file data (both finished and partial).</summary>
    public void DeleteData(Guid id)
    {
        TryDelete(PathFor(id));
        TryDelete(PartPathFor(id));
        TryDelete(CoverPathFor(id));
    }

    /// <summary>The cover picture of an audio file (only the safe image types are ever saved).</summary>
    public IResult ServeCover(HttpContext http, FileEntry entry)
    {
        var info = AudioTags.Parse(entry.MediaInfo);
        var path = CoverPathFor(entry.Id);
        if (info?.Cover is null || !File.Exists(path))
            return Results.NotFound();
        http.Response.Headers.CacheControl = "private, no-cache";
        http.Response.Headers.ContentSecurityPolicy = "default-src 'none'";
        return Results.File(path, info.Cover,
            lastModified: new DateTimeOffset(entry.CreatedUtc, TimeSpan.Zero),
            entityTag: new EntityTagHeaderValue($"\"{entry.Id:N}c\""));
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); }
        catch (IOException) { /* already gone or locked - the cleanup service retries later */ }
    }
}
