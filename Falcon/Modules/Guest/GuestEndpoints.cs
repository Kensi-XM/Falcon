using Falcon.Infrastructure;
using Microsoft.AspNetCore.Mvc;

namespace Falcon.Modules.Guest;

public record GuestPostRequest(string? Nick, string? Text, string? Work = null, long Answer = 0);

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

        // GET /api/guest/work -> { token, seed, bits } - see GuestWork.cs
        guest.MapGet("/work", (GuestChat chat) => chat.NewWork());

        // POST /api/guest/messages { nick, text } - a new browser adds { work: token, answer }
        guest.MapPost("/messages", (GuestPostRequest req, GuestChat chat, HttpContext http) =>
        {
            var nick = GuestChat.Clean(req.Nick);
            var text = GuestChat.Clean(req.Text);
            if (nick.Length > GuestChat.MaxNick || !GuestChat.Visible(nick))
                return ApiErrors.Problem("GuestNick", "Nickname: 1-24 characters", StatusCodes.Status400BadRequest);
            if (text.Length > GuestChat.MaxText || !GuestChat.Visible(text))
                return ApiErrors.Problem("GuestText", "Message: 1-1000 characters", StatusCodes.Status400BadRequest);
            var (message, refusal) = chat.Add(http, nick, text, req.Work, req.Answer);
            return refusal switch
            {
                GuestChat.Refusal.None => Results.Ok(message),
                GuestChat.Refusal.WorkNeeded => ApiErrors.Problem("GuestWork", "Solve /api/guest/work first", StatusCodes.Status403Forbidden),
                GuestChat.Refusal.Banned => ApiErrors.Problem("GuestBanned", "You can't write here", StatusCodes.Status403Forbidden),
                _ => ApiErrors.Problem("TooManyMessages", "Too many messages", StatusCodes.Status429TooManyRequests),
            };
        }).WithMetadata(new RequestSizeLimitAttribute(16 * 1024));
    }
}
