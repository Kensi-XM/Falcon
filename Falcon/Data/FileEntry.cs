namespace Falcon.Data;

/// <summary>Where a file belongs and therefore who may see it.</summary>
public enum FileScope
{
    /// <summary>The uploader's personal folder - visible only to them.</summary>
    Personal,
    /// <summary>Shared folder - visible to everyone with access to FILES.</summary>
    Shared,
    /// <summary>Chat attachment - visible to everyone with access to CHAT once sent.</summary>
    Chat,
}

public enum FileStatus
{
    /// <summary>Chunks are still arriving; the data lives in "{id}.part".</summary>
    Uploading,
    /// <summary>Upload finished; the data lives in "{id}".</summary>
    Ready,
}

/// <summary>
/// Metadata of an uploaded file. The bytes are stored on disk under the file's Id
/// (never under the user-supplied name), so a name like "../../etc/passwd" is harmless.
/// </summary>
public class FileEntry
{
    public Guid Id { get; set; }

    public FileScope Scope { get; set; }
    public FileStatus Status { get; set; }

    /// <summary>Identity user id of the uploader.</summary>
    public string OwnerId { get; set; } = "";
    public string OwnerName { get; set; } = "";

    /// <summary>Original file name, cleaned of any path parts.</summary>
    public string FileName { get; set; } = "";

    /// <summary>MIME type derived from the extension on the server (not trusted from the client).</summary>
    public string ContentType { get; set; } = "application/octet-stream";

    public long Size { get; set; }

    public DateTime CreatedUtc { get; set; }

    /// <summary>Audio files: tags read after the upload (JSON of AudioInfo); null = not read yet.</summary>
    public string? MediaInfo { get; set; }

    /// <summary>Set when a chat attachment has been sent with a message.</summary>
    public long? ChatMessageId { get; set; }
    public ChatMessageEntity? ChatMessage { get; set; }
}

/// <summary>A chat message stored in the database (history survives restarts).</summary>
public class ChatMessageEntity
{
    public long Id { get; set; }
    public int RoomId { get; set; } = ChatRoom.Main;
    public string UserId { get; set; } = "";
    public string UserName { get; set; } = "";
    public string Text { get; set; } = "";
    public DateTime TimeUtc { get; set; }
    /// <summary>When the author last changed the text; null = never edited.</summary>
    public DateTime? EditedUtc { get; set; }
    /// <summary>The message this one answers (same room). Becomes null when that one is deleted.</summary>
    public long? ReplyToId { get; set; }
    public ChatMessageEntity? ReplyTo { get; set; }
    public List<FileEntry> Attachments { get; set; } = [];
}
