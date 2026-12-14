using System.Text.Json;

namespace AgentPlatform.ShirobotConnector;

/// <summary>
/// Persists monotonic connector event sequence, idempotent action results, and conversation->instance routing.
/// </summary>
public sealed class EventJournal
{
    private const int MaxRetainedEvents = 4000;

    private readonly object _gate = new();
    private readonly string _eventsPath;
    private readonly string _statePath;
    private readonly List<EventFrame> _events = [];
    private readonly Dictionary<string, string> _actions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, RouteTarget> _routes = new(StringComparer.Ordinal);
    private long _head;

    public sealed record RouteTarget(string InstanceId, string Platform, string Kind, string? Name);

    private sealed class PersistedState
    {
        public long Head { get; set; }
        public Dictionary<string, string> Actions { get; set; } = new(StringComparer.Ordinal);
        public Dictionary<string, RouteTarget> Routes { get; set; } = new(StringComparer.Ordinal);
    }

    public EventJournal(string dataDirectory)
    {
        Directory.CreateDirectory(dataDirectory);
        _eventsPath = Path.Combine(dataDirectory, "events.jsonl");
        _statePath = Path.Combine(dataDirectory, "state.json");
        Load();
    }

    public long Head
    {
        get
        {
            lock (_gate) return _head;
        }
    }

    public EventFrame Append(ProtocolMessage message, bool self, string? instanceId = null)
    {
        lock (_gate)
        {
            if (!string.IsNullOrWhiteSpace(instanceId))
            {
                _routes[message.Conversation.ConversationId] = new RouteTarget(
                    instanceId,
                    message.Conversation.Platform,
                    message.Conversation.Kind,
                    message.Conversation.Name);
            }

            _head++;
            var frame = new EventFrame(
                V: 1,
                Kind: "event",
                Seq: _head,
                Ts: ProtocolJson.UtcNow(),
                Payload: new EventPayload("message.created", message, self));
            _events.Add(frame);
            if (_events.Count > MaxRetainedEvents)
            {
                _events.RemoveRange(0, _events.Count - MaxRetainedEvents);
            }

            AppendEventLine(frame);
            SaveStateLocked();
            return frame;
        }
    }

    public EventFrame RecordAction(string actionId, ProtocolMessage message, string? instanceId = null)
    {
        lock (_gate)
        {
            _actions[actionId] = message.MessageId;
            if (_actions.Count > MaxRetainedEvents)
            {
                var overflow = _actions.Keys.Take(_actions.Count - MaxRetainedEvents).ToArray();
                foreach (var key in overflow) _actions.Remove(key);
            }

            return Append(message, self: true, instanceId: instanceId);
        }
    }

    public string? TryGetActionMessageId(string actionId)
    {
        lock (_gate)
        {
            return _actions.TryGetValue(actionId, out var messageId) ? messageId : null;
        }
    }

    public RouteTarget? ResolveRoute(string conversationId)
    {
        lock (_gate)
        {
            return _routes.TryGetValue(conversationId, out var target) ? target : null;
        }
    }

    public IReadOnlyList<EventFrame> After(long fromSeq)
    {
        lock (_gate)
        {
            return _events.Where(e => e.Seq > fromSeq).ToArray();
        }
    }

    private void Load()
    {
        lock (_gate)
        {
            if (File.Exists(_statePath))
            {
                try
                {
                    var state = JsonSerializer.Deserialize<PersistedState>(
                        File.ReadAllText(_statePath),
                        ProtocolJson.Options);
                    if (state is not null)
                    {
                        _head = state.Head;
                        foreach (var kv in state.Actions) _actions[kv.Key] = kv.Value;
                        foreach (var kv in state.Routes) _routes[kv.Key] = kv.Value;
                    }
                }
                catch
                {
                    // Start clean if state file is corrupted.
                }
            }

            if (File.Exists(_eventsPath))
            {
                foreach (var line in File.ReadLines(_eventsPath))
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    try
                    {
                        var frame = JsonSerializer.Deserialize<EventFrame>(line, ProtocolJson.Options);
                        if (frame is null) continue;
                        _events.Add(frame);
                        if (frame.Seq > _head) _head = frame.Seq;
                    }
                    catch
                    {
                        // Ignore truncated trailing line.
                    }
                }

                if (_events.Count > MaxRetainedEvents)
                {
                    _events.RemoveRange(0, _events.Count - MaxRetainedEvents);
                }
            }
        }
    }

    private void AppendEventLine(EventFrame frame)
    {
        File.AppendAllText(_eventsPath, ProtocolJson.Serialize(frame) + "\n");
    }

    private void SaveStateLocked()
    {
        var state = new PersistedState
        {
            Head = _head,
            Actions = new Dictionary<string, string>(_actions, StringComparer.Ordinal),
            Routes = new Dictionary<string, RouteTarget>(_routes, StringComparer.Ordinal),
        };
        var tmp = _statePath + ".tmp";
        File.WriteAllText(tmp, ProtocolJson.Serialize(state));
        File.Move(tmp, _statePath, overwrite: true);
    }
}
