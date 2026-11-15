using System.Security.Claims;
using Falcon.Data;
using Falcon.Infrastructure;
using Falcon.Infrastructure.Auth;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Files;

/// <summary>
/// File sharing: every user has a personal folder (only they see it) and there is one
/// shared folder for everyone with access to FILES. Uploading goes through /api/uploads
/// (chunked, resumable); this module lists, serves and deletes files.
/// </summary>
public sealed class FilesModule : IFalconModule
{
    public string Id => "files";
    public string Title => "FILES";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/files?scope=personal|shared
        api.MapGet("/", async (string? scope, ClaimsPrincipal me, FalconDbContext db) =>
        {
            var shared = string.Equals(scope, "shared", StringComparison.OrdinalIgnoreCase);
            var userId = me.UserId();

            var query = db.Files.Where(f => f.Status == FileStatus.Ready);
            query = shared
                ? query.Where(f => f.Scope == FileScope.Shared)
                : query.Where(f => f.Scope == FileScope.Personal && f.OwnerId == userId);

            var files = await query.OrderByDescending(f => f.CreatedUtc).ToListAsync();
            return files.Select(f => FileDto.From(f, me));
        });

        // GET /api/files/{id}/content            - show in the browser (images, video, audio)
        // GET /api/files/{id}/content?download=true - always download
        api.MapGet("/{id:guid}/content", async (Guid id, bool? download, HttpContext http, ClaimsPrincipal me,
            FalconDbContext db, FileStorage storage) =>
        {
            var entry = await db.Files.FindAsync(id);
            if (entry is null || !CanRead(entry, me)) return Results.NotFound();
            return storage.Serve(http, entry, download == true);
        });

        // DELETE /api/files/{id} - personal: owner; shared: uploader or admin.
        api.MapDelete("/{id:guid}", async (Guid id, ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
        {
            var entry = await db.Files.FindAsync(id);
            if (entry is null || !CanRead(entry, me)) return Results.NotFound();
            if (!FileDto.From(entry, me).CanDelete)
                return ApiErrors.Problem("AccessDenied", "Only the uploader or an admin can delete this file",
                    StatusCodes.Status403Forbidden);

            db.Files.Remove(entry);
            await db.SaveChangesAsync();
            storage.DeleteData(id);
            return Results.NoContent();
        });
    }

    // Personal files are private (even the admin can't open them); chat files are not served here.
    private static bool CanRead(FileEntry f, ClaimsPrincipal me) => f.Status == FileStatus.Ready && f.Scope switch
    {
        FileScope.Personal => f.OwnerId == me.UserId(),
        FileScope.Shared => true,
        _ => false,
    };
}
