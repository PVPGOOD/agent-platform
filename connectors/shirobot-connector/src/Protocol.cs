using System.Text.Json;
using System.Text.Json.Serialization;

namespace AgentPlatform.ShirobotConnector;

public static class ProtocolJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static string UtcNow() => DateTimeOffset.UtcNow.ToString("O");

    public static string Serialize<T>(T value) => JsonSerializer.Serialize(value, Options);
}

public sealed record ProtocolUserRef(
    string Platform,
    string UserId,
    string? Nickname = null,
    string? PlatformRole = null,
    string? AvatarUrl = null);

public sealed record ProtocolConversationRef(
    string Platform,
    string ConversationId,
    string Kind,
    string? Name = null,
    int? MemberCount = null);

public sealed record ProtocolSegment(
    string Type,
    string? Text = null,
    ProtocolUserRef? User = null,
    string? MessageId = null,
    string? Kind = null,
    string? MediaId = null,
    string? Url = null,
    string? SourceUrl = null,
    string? FileName = null,
    string? MimeType = null,
    long? Size = null,
    string? LocalPath = null,
    string? Summary = null,
    string? Transcript = null,
    object? Raw = null);

public sealed record ProtocolMessage(
    string MessageId,
    ProtocolConversationRef Conversation,
    ProtocolUserRef Sender,
    IReadOnlyList<ProtocolSegment> Segments,
    string SentAt,
    bool? SupportsMarkdown = null);

public sealed record ProtocolCapabilities(
    bool MessageEdit,
    bool MessageRecall,
    bool Reaction,
    bool Typing,
    bool Quote,
    bool Mention,
    IReadOnlyList<string> Segments,
    int MaxTextLength,
    bool HistoryFetch);

public sealed record HelloPayload(
    string ConnectorId,
    int Protocol,
    ProtocolCapabilities Capabilities,
    long LastAckSeq);

public sealed record EventPayload(
    string Type,
    ProtocolMessage Message,
    bool Self);

public sealed record ResultData(string MessageId);

public sealed record ErrorPayload(string Code, string Message);

public sealed record ResultPayload(
    bool Ok,
    ResultData? Data = null,
    ErrorPayload? Error = null);

public sealed record SimpleFrame(
    int V,
    string Kind,
    string Ts,
    object Payload);

public sealed record EventFrame(
    int V,
    string Kind,
    long Seq,
    string Ts,
    EventPayload Payload);

public sealed record ResultFrame(
    int V,
    string Kind,
    string Id,
    string Ts,
    ResultPayload Payload);

public sealed record IncomingSendAction(
    string Id,
    ProtocolConversationRef Conversation,
    IReadOnlyList<ProtocolSegment> Segments);
