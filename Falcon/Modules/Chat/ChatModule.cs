using Falcon.Infrastructure.Modules;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Modules.Chat;

public record ChatMessage(string User, string Text, DateTimeOffset Time);

/// <summary>Recent messages kept in memory. Can be moved to the database (FalconDbContext) later.</summary>
public sealed class ChatHistory
{
    private const int Capacity = 100;
    private readonly Queue<ChatMessage> _messages = new();
    private readonly Lock _lock = new();

    public void Add(ChatMessage message)
    {
        lock (_lock)
        {
            _messages.Enqueue(message);
            while (_messages.Count > Capacity) _messages.Dequeue();
        }
    }

    public ChatMessage[] Snapshot()
    {
        lock (_lock) return _messages.ToArray();
    }
}

/// <summary>
/// Two-way SignalR hub. The browser calls Send("text"),
/// the server broadcasts a "message" event to everyone connected.
/// The author comes from the auth cookie (Context.User), so the name cannot be spoofed.
/// </summary>
public sealed class ChatHub(ChatHistory history) : Hub
{
    public const int MaxLength = 500;

    public async Task Send(string text)
    {
        text = text?.Trim() ?? "";
        // The error text is a code that the client translates (err.MessageLength in i18n.js).
        if (text.Length is 0 or > MaxLength)
            throw new HubException("MessageLength");

        var user = Context.User?.Identity?.Name ?? "unknown";
        var message = new ChatMessage(user, text, DateTimeOffset.UtcNow);

        history.Add(message);
        await Clients.All.SendAsync("message", message);
    }
}

public sealed class ChatModule : IFalconModule
{
    public string Id => "chat";
    public string Title => "CHAT";
    public ModuleAccess Access => ModuleAccess.Granted;

    public void AddServices(IServiceCollection services, IConfiguration configuration)
    {
        services.AddSingleton<ChatHistory>();
    }

    public void MapEndpoints(RouteGroupBuilder api)
    {
        // GET /api/chat/history
        api.MapGet("/history", (ChatHistory history) => history.Snapshot());
    }

    public void MapHubs(IEndpointRouteBuilder app, string policy)
    {
        app.MapHub<ChatHub>("/hubs/chat").RequireAuthorization(policy);
    }
}
