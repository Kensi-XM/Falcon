using System.Collections.Concurrent;
using System.Reflection;
using Falcon.Data;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.SignalR;

namespace Falcon.Infrastructure.Modules;

/// <summary>Marks which module a SignalR hub belongs to (its access rules apply).</summary>
[AttributeUsage(AttributeTargets.Class)]
public sealed class FalconHubAttribute(string moduleId) : Attribute
{
    public string ModuleId { get; } = moduleId;
}

/// <summary>Open SignalR connections of module hubs: who is connected to which module.</summary>
public sealed class HubConnectionRegistry
{
    public sealed record Entry(HubCallerContext Context, string UserId, string ModuleId);

    private readonly ConcurrentDictionary<string, Entry> _connections = new();

    public void Add(Entry entry) => _connections[entry.Context.ConnectionId] = entry;
    public void Remove(string connectionId) => _connections.TryRemove(connectionId, out _);
    public IReadOnlyCollection<Entry> Snapshot() => _connections.Values.ToArray();
}

/// <summary>Registers connections of hubs marked with [FalconHub] in the registry.</summary>
public sealed class HubAccessFilter(HubConnectionRegistry registry) : IHubFilter
{
    public async Task OnConnectedAsync(HubLifetimeContext context, Func<HubLifetimeContext, Task> next)
    {
        var module = context.Hub.GetType().GetCustomAttribute<FalconHubAttribute>();
        if (module is not null && context.Context.UserIdentifier is { } userId)
            registry.Add(new HubConnectionRegistry.Entry(context.Context, userId, module.ModuleId));
        await next(context);
    }

    public async Task OnDisconnectedAsync(HubLifetimeContext context, Exception? exception,
        Func<HubLifetimeContext, Exception?, Task> next)
    {
        registry.Remove(context.Context.ConnectionId);
        await next(context, exception);
    }
}

/// <summary>
/// Access to a hub is checked when the connection opens; a live connection would otherwise
/// keep working after the admin removes the permission or deletes the user. Every minute this
/// service re-checks every open connection against the database and closes the ones that lost access.
/// </summary>
public sealed class HubAccessWatchdog(
    HubConnectionRegistry registry,
    IServiceScopeFactory scopes,
    ILogger<HubAccessWatchdog> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken))
            {
                try { await CheckAsync(); }
                catch (Exception ex) { logger.LogWarning(ex, "Hub access check failed"); }
            }
        }
        catch (OperationCanceledException)
        {
            // Normal shutdown.
        }
    }

    private async Task CheckAsync()
    {
        var connections = registry.Snapshot();
        if (connections.Count == 0) return;

        using var scope = scopes.CreateScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<FalconUser>>();
        var principals = scope.ServiceProvider.GetRequiredService<IUserClaimsPrincipalFactory<FalconUser>>();

        foreach (var group in connections.GroupBy(c => c.UserId))
        {
            // Current rights from the database (user may be deleted or have lost a checkbox).
            var user = await users.FindByIdAsync(group.Key);
            var principal = user is null ? null : await principals.CreateAsync(user);

            foreach (var connection in group)
            {
                var module = FalconModules.All.FirstOrDefault(m => m.Id == connection.ModuleId);
                if (principal is not null && module is not null && FalconModules.CanAccess(principal, module))
                    continue;

                logger.LogInformation("Closing {Module} connection of user {User}: access revoked",
                    connection.ModuleId, user?.UserName ?? group.Key);
                registry.Remove(connection.Context.ConnectionId);
                connection.Context.Abort();
            }
        }
    }
}
