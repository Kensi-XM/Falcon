using Falcon.Infrastructure;
using Microsoft.AspNetCore.Mvc;

namespace Falcon.Modules.Guest;

public record GuestPostRequest(string? Nick, string? Text);

/// <summary>
/// The only API open without a login besides the login itself. These endpoints never look at who
/// is logged in and use nothing but <see cref="GuestChat"/>. Off (the default) = 404.
/// </summary>
public static class GuestEndpoints
{
    public static void MapGuestEndpoints(this WebApplication app)
    {
        var guest = app.MapGroup("/api/guest").AllowAnonymous();
        guest.AddEndpointFilter(async (ctx, next) =>
        {
            ctx.HttpContext.Response.Headers.CacheControl = "no-store";
            return ctx.HttpContext.RequestServices.GetRequiredService<ServerSettings>().GuestChat
                ? await next(ctx)
                : ApiErrors.Problem("GuestChatOff", "The guest chat is closed", StatusCodes.Status404NotFound);
        });

        // GET /api/guest/messages?after=12&revision=... -> { revision, me, messages }
        guest.MapGet("/messages", (GuestChat chat, HttpContext http, long after = 0, long revision = 0) =>
        {
            var (current, messages) = chat.Read(after, revision);
            return Results.Ok(new { revision = current, me = chat.TagOf(http.Request), messages });
        });

        // POST /api/guest/messages { nick, text }
        guest.MapPost("/messages", (GuestPostRequest req, GuestChat chat, HttpContext http) =>
        {
            var nick = GuestChat.Clean(req.Nick);
            var text = GuestChat.Clean(req.Text);
            if (nick.Length > GuestChat.MaxNick || !GuestChat.Visible(nick))
                return ApiErrors.Problem("GuestNick", "Nickname: 1-24 characters", StatusCodes.Status400BadRequest);
            if (text.Length > GuestChat.MaxText || !GuestChat.Visible(text))
                return ApiErrors.Problem("GuestText", "Message: 1-1000 characters", StatusCodes.Status400BadRequest);
            return chat.Add(http, nick, text) is { } message
                ? Results.Ok(message)
                : ApiErrors.Problem("TooManyMessages", "Too many messages", StatusCodes.Status429TooManyRequests);
        }).WithMetadata(new RequestSizeLimitAttribute(16 * 1024));
    }
}
