using System.Security.Claims;
using System.Threading.RateLimiting;
using Falcon.Data;
using Falcon.Infrastructure.Modules;
using Falcon.Infrastructure.Storage;
using Microsoft.AspNetCore.SignalR;
using Microsoft.EntityFrameworkCore;

namespace Falcon.Modules.Chat;

public record AttachmentDto(Guid Id, string Name, long Size, string ContentType, string Kind)
{
    public static AttachmentDto From(FileEntry f) =>
        new(f.Id, f.FileName, f.Size, f.ContentType, FileStorage.KindOf(f.ContentType));
}

public record ChatMessageDto(long Id, string User, string Text, DateTime Time, AttachmentDto[] Attachments)
{
    public static ChatMessageDto From(ChatMessageEntity m) => new(
        m.Id, m.UserName, m.Text, m.TimeUtc,
        m.Attachments.OrderBy(a => a.FileName).Select(AttachmentDto.From).ToArray());
}

/// <summary>
/// Two-way SignalR hub. The browser calls Send("text", [attachment ids]),
/// the server saves the message and broadcasts a "message" event to everyone connected.
/// The author comes from the auth cookie (Context.User), so the name cannot be spoofed.
/// Attachments are uploaded beforehand via /api/uploads (scope "chat").
/// </summary>
[FalconHub("chat")]
public sealed class ChatHub(FalconDbContext db) : Hub
{
    public const int MaxLength = 10000; // room for PGP messages; same as MAX_LENGTH in chat.js
    public const int MaxAttachments = 10;

    // Flood protection per user: a burst of 10 messages, then 1 per second.
    private static readonly PartitionedRateLimiter<string> SendLimiter =
        PartitionedRateLimiter.Create<string, string>(userId => RateLimitPartition.GetTokenBucketLimiter(userId,
            _ => new TokenBucketRateLimiterOptions
            {
                TokenLimit = 10,
                TokensPerPeriod = 1,
                ReplenishmentPeriod = TimeSpan.FromSeconds(1),
                QueueLimit = 0,
            }));

    public async Task Send(string? text, Guid[]? attachments)
    {
        using (var lease = SendLimiter.AttemptAcquire(Context.User?.UserId() ?? Context.ConnectionId))
        {
            if (!lease.IsAcquired)
                throw new HubException("TooManyMessages");
        }

        text = text?.Trim() ?? "";
        attachments = (attachments ?? []).Distinct().ToArray();

        // Error texts are codes that the client translates (err.* in i18n.js).
        if (text.Length > MaxLength || (text.Length == 0 && attachments.Length == 0))
            throw new HubException("MessageLength");
        if (attachments.Length > MaxAttachments)
            throw new HubException("TooManyAttachments");

        var userId = Context.User?.UserId() ?? throw new HubException("AccessDenied");

        // Only the sender's own, finished, not-yet-sent chat uploads may be attached.
        var files = attachments.Length == 0
            ? []
            : await db.Files
                .Where(f => attachments.Contains(f.Id) && f.OwnerId == userId &&
                            f.Scope == FileScope.Chat && f.Status == FileStatus.Ready && f.ChatMessageId == null)
                .ToListAsync();
        if (files.Count != attachments.Length)
            throw new HubException("AttachmentInvalid");

        var message = new ChatMessageEntity
        {
            UserId = userId,
            UserName = Context.User?.Identity?.Name ?? "unknown",
            Text = text,
            TimeUtc = DateTime.UtcNow,
            Attachments = files,
        };
        db.ChatMessages.Add(message);
        await db.SaveChangesAsync();

        await Clients.All.SendAsync("message", ChatMessageDto.From(message));
    }
}

public sealed class ChatModule : IFalconModule
{
    public string Id => "chat";
    public string Title => "CHAT";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/chat/history - the last 100 messages (stored in the database).
        api.MapGet("/history", async (FalconDbContext db) =>
        {
            var messages = await db.ChatMessages
                .Include(m => m.Attachments)
                .OrderByDescending(m => m.Id)
                .Take(100)
                .ToListAsync();
            return messages.OrderBy(m => m.Id).Select(ChatMessageDto.From);
        });

        // GET /api/chat/files/{id}/content[?download=true] - an attachment.
        // Visible to all chat users once sent; before that only to the uploader.
        api.MapGet("/files/{id:guid}/content", async (Guid id, bool? download, HttpContext http,
            ClaimsPrincipal me, FalconDbContext db, FileStorage storage) =>
        {
            var entry = await db.Files.FindAsync(id);
            if (entry is null || entry.Scope != FileScope.Chat ||
                (entry.ChatMessageId is null && entry.OwnerId != me.UserId()))
                return Results.NotFound();
            return storage.Serve(http, entry, download == true);
        });
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChatHub>("/hubs/chat").RequireAuthorization(policy);
    }
}
