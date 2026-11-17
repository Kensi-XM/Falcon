namespace Falcon.Data;

/// <summary>
/// A chat room with its own history and auto-delete rules. Two open rooms exist (seeded by the
/// migration): 1 = the main chat, 2 = the private chat with auto-delete on by default. Both are
/// open to everyone with CHAT access.
///
/// Any chat user may create more rooms; those are closed: only their members (ChatRoomMember)
/// see the messages, attachments and music. The owner and chat moderators manage the members.
///
/// Both retention rules are optional and can be combined: a message goes when EITHER applies.
/// </summary>
public class ChatRoom
{
    public const int Main = 1;
    public const int Private = 2;
    public const int MaxNameLength = 32;

    public int Id { get; set; }
    public string Name { get; set; } = "";

    /// <summary>Open to every chat user (rooms 1 and 2); false = members only.</summary>
    public bool Open { get; set; }

    /// <summary>Who created a closed room; null for the open rooms or when the owner is gone.</summary>
    public string? OwnerId { get; set; }

    /// <summary>Keep only the newest N messages (the 51st deletes the 1st). Null = no limit.</summary>
    public int? KeepCount { get; set; }

    /// <summary>Delete messages older than this many minutes. Null = keep forever.</summary>
    public int? KeepMinutes { get; set; }
}

/// <summary>A member of a closed room. Deleting the user or the room removes the row.</summary>
public class ChatRoomMember
{
    public int RoomId { get; set; }
    public string UserId { get; set; } = "";
    public DateTime AddedUtc { get; set; }
}
