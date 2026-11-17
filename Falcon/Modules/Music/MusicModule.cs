using Falcon.Infrastructure.Modules;

namespace Falcon.Modules.Music;

/// <summary>
/// MUSIC: every music file ever sent to the chat as one playlist (wwwroot/js/panels/music.js).
/// The data comes from the chat (GET /api/chat/music), so it is open to everyone with CHAT
/// access - no checkbox of its own.
/// </summary>
public sealed class MusicModule : IFalconModule
{
    public string Id => "music";
    public string Title => "MUSIC";
    public ModuleAccess Access => ModuleAccess.Granted;
    public string? SameAccessAs => "chat";

    public void MapEndpoints(RouteGroupBuilder api) { }
}
