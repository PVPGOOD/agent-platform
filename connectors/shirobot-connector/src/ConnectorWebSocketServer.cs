using System.Collections.Concurrent;
using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace AgentPlatform.ShirobotConnector;

public sealed class ConnectorWebSocketServer : IAsyncDisposable
{
    private const int MaxFrameBytes = 1024 * 1024;

    private readonly string _listenUrl;
    private readonly string _token;
    private readonly string _connectorId;
    private readonly int _maxTextLength;
    private readonly EventJournal _journal;
    private readonly MediaCache _mediaCache;
    private readonly Func<IncomingSendAction, CancellationToken, Task<ResultPayload>> _onAction;
    private readonly Action<string> _logInfo;
    private readonly Action<string> _logWarn;
    private readonly HttpListener _listener = new();
    private readonly ConcurrentDictionary<Guid, ClientSession> _clients = new();
    private CancellationTokenSource? _cts;
    private Task? _acceptLoop;

    private sealed class ClientSession(WebSocket socket)
    {
        public WebSocket Socket { get; } = socket;
        public SemaphoreSlim SendLock { get; } = new(1, 1);
        public bool Authenticated { get; set; }
        public bool Resumed { get; set; }
    }

    public ConnectorWebSocketServer(
        string listenUrl,
        string token,
        string connectorId,
        int maxTextLength,
        EventJournal journal,
        MediaCache mediaCache,
        Func<IncomingSendAction, CancellationToken, Task<ResultPayload>> onAction,
        Action<string> logInfo,
        Action<string> logWarn)
    {
        _listenUrl = NormalizePrefix(listenUrl);
        _token = token;
        _connectorId = connectorId;
        _maxTextLength = Math.Clamp(maxTextLength, 500, 20000);
        _journal = journal;
        _mediaCache = mediaCache;
        _onAction = onAction;
        _logInfo = logInfo;
        _logWarn = logWarn;
    }

    public string MediaBaseUrl => _listenUrl.TrimEnd('/') + "/media/";

    public void Start()
    {
        _cts = new CancellationTokenSource();
        _listener.Prefixes.Add(_listenUrl);
        _listener.Start();
        _acceptLoop = Task.Run(() => AcceptLoopAsync(_cts.Token));
        _logInfo($"Agent Platform 连接器 WebSocket 服务已启动：{_listenUrl}");
    }

    public async Task BroadcastAsync(EventFrame frame, CancellationToken cancellationToken = default)
    {
        var json = ProtocolJson.Serialize(frame);
        foreach (var (_, session) in _clients)
        {
            if (!session.Resumed || session.Socket.State != WebSocketState.Open) continue;
            await SendTextAsync(session, json, cancellationToken);
        }
    }

    private async Task AcceptLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            HttpListenerContext context;
            try
            {
                context = await _listener.GetContextAsync().WaitAsync(ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (HttpListenerException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }

            if (!context.Request.IsWebSocketRequest)
            {
                _ = Task.Run(() => HandleHttpRequestAsync(context, ct), ct);
                continue;
            }

            _ = Task.Run(() => HandleClientAsync(context, ct), ct);
        }
    }

    private async Task HandleClientAsync(HttpListenerContext context, CancellationToken ct)
    {
        HttpListenerWebSocketContext wsContext;
        try
        {
            wsContext = await context.AcceptWebSocketAsync(subProtocol: null);
        }
        catch (Exception ex)
        {
            _logWarn($"接受 WebSocket 连接失败：{ex.Message}");
            context.Response.StatusCode = 500;
            context.Response.Close();
            return;
        }

        var id = Guid.NewGuid();
        var session = new ClientSession(wsContext.WebSocket);
        _clients[id] = session;

        using var handshakeCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        handshakeCts.CancelAfter(TimeSpan.FromSeconds(10));

        try
        {
            var hello = new SimpleFrame(
                V: 1,
                Kind: "hello",
                Ts: ProtocolJson.UtcNow(),
                Payload: new HelloPayload(
                    ConnectorId: _connectorId,
                    Protocol: 1,
                    Capabilities: new ProtocolCapabilities(
                        MessageEdit: false,
                        MessageRecall: false,
                        Reaction: false,
                        Typing: false,
                        Quote: true,
                        Mention: true,
                        Segments: ["text", "mention", "quote", "media"],
                        MaxTextLength: _maxTextLength,
                        HistoryFetch: false),
                    LastAckSeq: 0));
            await SendTextAsync(session, ProtocolJson.Serialize(hello), ct);

            while (session.Socket.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                var receiveToken = session.Authenticated ? ct : handshakeCts.Token;
                var raw = await ReceiveTextAsync(session.Socket, receiveToken);
                if (raw is null) break;

                await ProcessFrameAsync(session, raw, ct);
            }
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && !session.Authenticated)
        {
            _logWarn("Agent Platform 客户端认证超时，已断开连接");
            await TryCloseAsync(session.Socket, WebSocketCloseStatus.PolicyViolation, "Auth timeout");
        }
        catch (Exception ex) when (!ct.IsCancellationRequested)
        {
            _logWarn($"连接器会话异常断开：{ex.Message}");
        }
        finally
        {
            _clients.TryRemove(id, out _);
            await TryCloseAsync(session.Socket, WebSocketCloseStatus.NormalClosure, "Closing");
            session.Socket.Dispose();
            session.SendLock.Dispose();
        }
    }

    private async Task ProcessFrameAsync(ClientSession session, string raw, CancellationToken ct)
    {
        using var doc = JsonDocument.Parse(raw);
        var root = doc.RootElement;
        if (!root.TryGetProperty("v", out var versionProp) || versionProp.GetInt32() != 1)
        {
            await TryCloseAsync(session.Socket, WebSocketCloseStatus.PolicyViolation, "Unsupported version");
            return;
        }

        var kind = root.GetProperty("kind").GetString();
        var payload = root.GetProperty("payload");

        if (!session.Authenticated)
        {
            if (kind != "auth" || !payload.TryGetProperty("token", out var tokenProp) ||
                !ConstantTimeEquals(tokenProp.GetString() ?? "", _token))
            {
                await TryCloseAsync(session.Socket, WebSocketCloseStatus.PolicyViolation, "Unauthorized");
                return;
            }

            session.Authenticated = true;
            var ready = new SimpleFrame(1, "ready", ProtocolJson.UtcNow(), new { });
            await SendTextAsync(session, ProtocolJson.Serialize(ready), ct);
            _logInfo("Agent Platform 已完成认证并就绪");
            return;
        }

        switch (kind)
        {
            case "resume":
            {
                var fromSeq = payload.GetProperty("fromSeq").GetInt64();
                if (fromSeq > _journal.Head)
                {
                    var err = new SimpleFrame(
                        1,
                        "error",
                        ProtocolJson.UtcNow(),
                        new ErrorPayload("resume_gap", "续传水位超出连接器事件日志；请检查连接器状态文件"));
                    await SendTextAsync(session, ProtocolJson.Serialize(err), ct);
                    return;
                }

                foreach (var buffered in _journal.After(fromSeq))
                {
                    await SendTextAsync(session, ProtocolJson.Serialize(buffered), ct);
                }

                session.Resumed = true;
                break;
            }
            case "ping":
            {
                var pong = new SimpleFrame(1, "pong", ProtocolJson.UtcNow(), new { });
                await SendTextAsync(session, ProtocolJson.Serialize(pong), ct);
                break;
            }
            case "ack":
            case "pong":
                break;
            case "action":
            {
                if (!session.Resumed) return;
                var actionId = root.GetProperty("id").GetString() ?? "";
                var actionType = payload.GetProperty("type").GetString();
                if (actionType != "message.send" || string.IsNullOrWhiteSpace(actionId))
                {
                    var unsupported = new ResultFrame(
                        1,
                        "result",
                        actionId,
                        ProtocolJson.UtcNow(),
                        new ResultPayload(false, Error: new ErrorPayload("unsupported_action", "不支持的动作类型")));
                    await SendTextAsync(session, ProtocolJson.Serialize(unsupported), ct);
                    return;
                }

                var conversation = payload.GetProperty("conversation").Deserialize<ProtocolConversationRef>(ProtocolJson.Options)
                    ?? throw new InvalidDataException("Missing conversation");
                var segments = payload.GetProperty("segments").Deserialize<List<ProtocolSegment>>(ProtocolJson.Options)
                    ?? [];
                var resultPayload = await _onAction(new IncomingSendAction(actionId, conversation, segments), ct);
                var resultFrame = new ResultFrame(1, "result", actionId, ProtocolJson.UtcNow(), resultPayload);
                await SendTextAsync(session, ProtocolJson.Serialize(resultFrame), ct);
                break;
            }
            default:
                await TryCloseAsync(session.Socket, WebSocketCloseStatus.PolicyViolation, "Unknown frame kind");
                break;
        }
    }

    private static async Task<string?> ReceiveTextAsync(WebSocket socket, CancellationToken ct)
    {
        var buffer = new byte[8192];
        using var ms = new MemoryStream();
        while (true)
        {
            var result = await socket.ReceiveAsync(buffer, ct);
            if (result.MessageType == WebSocketMessageType.Close) return null;
            if (result.MessageType != WebSocketMessageType.Text)
            {
                await TryCloseAsync(socket, WebSocketCloseStatus.InvalidMessageType, "Text frames only");
                return null;
            }

            ms.Write(buffer, 0, result.Count);
            if (ms.Length > MaxFrameBytes)
            {
                await TryCloseAsync(socket, WebSocketCloseStatus.MessageTooBig, "Frame too large");
                return null;
            }

            if (result.EndOfMessage)
            {
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }
    }

    private static async Task SendTextAsync(ClientSession session, string text, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        await session.SendLock.WaitAsync(ct);
        try
        {
            if (session.Socket.State == WebSocketState.Open)
            {
                await session.Socket.SendAsync(bytes, WebSocketMessageType.Text, endOfMessage: true, ct);
            }
        }
        finally
        {
            session.SendLock.Release();
        }
    }

    private static async Task TryCloseAsync(WebSocket socket, WebSocketCloseStatus status, string reason)
    {
        try
        {
            if (socket.State is WebSocketState.Open or WebSocketState.CloseReceived)
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await socket.CloseAsync(status, reason, cts.Token);
            }
        }
        catch
        {
            // Ignore close errors.
        }
    }

    private async Task HandleHttpRequestAsync(HttpListenerContext context, CancellationToken ct)
    {
        try
        {
            var path = context.Request.Url?.AbsolutePath ?? "";
            var method = context.Request.HttpMethod;
            const string marker = "/media/";
            var idx = path.IndexOf(marker, StringComparison.OrdinalIgnoreCase);
            var isGetMedia = string.Equals(method, "GET", StringComparison.OrdinalIgnoreCase) && idx >= 0;
            var isPostMedia = string.Equals(method, "POST", StringComparison.OrdinalIgnoreCase) &&
                (path.EndsWith("/media", StringComparison.OrdinalIgnoreCase) ||
                 path.EndsWith("/media/", StringComparison.OrdinalIgnoreCase));

            if (!isGetMedia && !isPostMedia)
            {
                context.Response.StatusCode = 426;
                context.Response.Close();
                return;
            }

            var authHeader = context.Request.Headers["Authorization"] ?? "";
            var provided = authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
                ? authHeader["Bearer ".Length..].Trim()
                : "";
            if (!ConstantTimeEquals(provided, _token))
            {
                context.Response.StatusCode = 401;
                context.Response.Close();
                return;
            }

            if (isPostMedia)
            {
                var rawFileName = context.Request.Headers["X-File-Name"];
                var decodedFileName = string.IsNullOrWhiteSpace(rawFileName)
                    ? null
                    : Uri.UnescapeDataString(rawFileName);
                var kind = context.Request.Headers["X-Media-Kind"] ?? "file";
                var saved = await _mediaCache.SaveStreamAsync(
                    context.Request.InputStream,
                    kind,
                    decodedFileName,
                    context.Request.ContentType,
                    maxMegabytes: 100,
                    retentionHours: 24,
                    ct);
                if (saved is null)
                {
                    context.Response.StatusCode = 413;
                    context.Response.Close();
                    return;
                }

                var payload = JsonSerializer.SerializeToUtf8Bytes(new
                {
                    mediaId = saved.MediaId,
                    kind = saved.Kind,
                    fileName = saved.FileName,
                    mimeType = saved.MimeType,
                    size = saved.Size,
                    url = MediaBaseUrl + saved.MediaId,
                });
                context.Response.StatusCode = 201;
                context.Response.ContentType = "application/json; charset=utf-8";
                context.Response.ContentLength64 = payload.Length;
                await context.Response.OutputStream.WriteAsync(payload, ct);
                context.Response.Close();
                return;
            }

            var mediaId = path[(idx + marker.Length)..].Trim('/');
            var cached = _mediaCache.TryGet(mediaId);
            if (cached is null)
            {
                context.Response.StatusCode = 404;
                context.Response.Close();
                return;
            }

            context.Response.StatusCode = 200;
            context.Response.ContentType = cached.MimeType;
            context.Response.ContentLength64 = new FileInfo(cached.LocalPath).Length;
            context.Response.AddHeader("Cache-Control", "private, max-age=3600");
            context.Response.AddHeader(
                "Content-Disposition",
                $"inline; filename*=UTF-8''{Uri.EscapeDataString(cached.FileName)}");
            await using var file = File.OpenRead(cached.LocalPath);
            await file.CopyToAsync(context.Response.OutputStream, ct);
            context.Response.Close();
        }
        catch
        {
            try { context.Response.Abort(); } catch { }
        }
    }

    private static bool ConstantTimeEquals(string a, string b)
    {
        var ba = Encoding.UTF8.GetBytes(a);
        var bb = Encoding.UTF8.GetBytes(b);
        return ba.Length == bb.Length && CryptographicOperations.FixedTimeEquals(ba, bb);
    }

    private static string NormalizePrefix(string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.StartsWith("ws://", StringComparison.OrdinalIgnoreCase))
            trimmed = "http://" + trimmed["ws://".Length..];
        else if (trimmed.StartsWith("wss://", StringComparison.OrdinalIgnoreCase))
            trimmed = "https://" + trimmed["wss://".Length..];
        if (!trimmed.EndsWith('/')) trimmed += "/";
        return trimmed;
    }

    public async ValueTask DisposeAsync()
    {
        if (_cts is not null)
        {
            await _cts.CancelAsync();
        }

        try
        {
            if (_listener.IsListening) _listener.Stop();
            _listener.Close();
        }
        catch
        {
            // Ignore shutdown errors.
        }

        if (_acceptLoop is not null)
        {
            try { await _acceptLoop; } catch { }
        }

        foreach (var (_, session) in _clients)
        {
            await TryCloseAsync(session.Socket, WebSocketCloseStatus.NormalClosure, "Server stopped");
            session.Socket.Dispose();
            session.SendLock.Dispose();
        }

        _clients.Clear();
        _cts?.Dispose();
    }
}
