namespace Falcon.Data;

/// <summary>
/// A chat room with its own history and auto-delete rules. Two rooms exist (seeded by the
/// migration): 1 = the main chat, 2 = the private chat with auto-delete on by default.
/// Both rules are optional and can be combined: a message goes when EITHER applies.
/// </summary>
public class ChatRoom
{
    public const int Main = 1;
    public const int Private = 2;

    public int Id { get; set; }
    public string Name { get; set; } = "";

    /// <summary>Keep only the newest N messages (the 51st deletes the 1st). Null = no limit.</summary>
    public int? KeepCount { get; set; }

    /// <summary>Delete messages older than this many minutes. Null = keep forever.</summary>
    public int? KeepMinutes { get; set; }
}
