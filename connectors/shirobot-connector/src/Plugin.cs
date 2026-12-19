using Microsoft.Extensions.Caching.Memory;
using ShiroBot.Model.QQ;
using ShiroBot.SDK.Abstractions;
using ShiroBot.SDK.Core;
using ShiroBot.SDK.Models;
using ShiroBot.SDK.Plugin;

namespace AgentPlatform.ShirobotConnector;

[BotPlugin(
    "agent-platform-connector",
    Name = "Agent Platform QQ 连接器",
    Version = "0.1.0",
    Description = "将 ShiroBot（QQ 等适配器）接入 Agent Platform 的 WebSocket 连接器插件。",
    Author = "Agent Platform",
    Category = PluginCategory.Utility,
    Priority = 10,
    IsPluginSingleFile = true)]
public sealed class Plugin : PluginBase<ConnectorConfig>
{
    private const string PlatformBotUserId = "bot";

    private readonly SemaphoreSlim _serverLock = new(1, 1);
    private readonly MemoryCache _profiles = new(new MemoryCacheOptions { SizeLimit = 512 });
    private EventJournal? _journal;
    private MediaCache? _mediaCache;
    private ConnectorWebSocketServer? _server;

    protected override void ConfigureRoutes()
    {
        // MapAll 属于旁听模式，不会拦截其他优先级更高的命令插件
        GroupCommands.MapAll(HandleInboundMessageAsync);
        DirectCommands.MapAll(HandleInboundMessageAsync);
    }

    protected override async Task LoadAsync()
    {
        _journal = new EventJournal(Path.Combine(Context.PluginDirectory, "connector-journal"));
        _mediaCache = new MediaCache(Path.Combine(Context.PluginDirectory, "media"));
        await ApplyServerConfigAsync(Settings);
    }

    protected override async Task OnConfigChangedAsync(
        ConnectorConfig previous,
        ConnectorConfig current,
        CancellationToken cancellationToken)
    {
        var needsRestart =
            previous.Enabled != current.Enabled ||
            !string.Equals(previous.ListenUrl, current.ListenUrl, StringComparison.Ordinal) ||
            !string.Equals(previous.Token, current.Token, StringComparison.Ordinal) ||
            !string.Equals(previous.ConnectorId, current.ConnectorId, StringComparison.Ordinal) ||
            previous.MaxTextLength != current.MaxTextLength;

        if (needsRestart)
        {
            await ApplyServerConfigAsync(current);
        }
    }

    protected override async Task OnUnloadAsync()
    {
        await StopServerAsync();
        _mediaCache?.Dispose();
        _mediaCache = null;
        _profiles.Dispose();
        _serverLock.Dispose();
    }

    private async Task ApplyServerConfigAsync(ConnectorConfig config)
    {
        await _serverLock.WaitAsync();
        try
        {
            await StopServerLockedAsync();
            if (!config.Enabled || _journal is null || _mediaCache is null) return;

            var server = new ConnectorWebSocketServer(
                listenUrl: config.ListenUrl,
                token: config.Token,
                connectorId: string.IsNullOrWhiteSpace(config.ConnectorId) ? "shirobot-qq" : config.ConnectorId.Trim(),
                maxTextLength: config.MaxTextLength,
                journal: _journal,
                mediaCache: _mediaCache,
                onAction: HandleOutboundActionAsync,
                logInfo: msg => BotLog.Info(msg),
                logWarn: msg => BotLog.Warning(msg));
            server.Start();
            _server = server;
        }
        catch (Exception ex)
        {
            BotLog.Error($"启动 Agent Platform 连接器失败：{ex.Message}");
        }
        finally
        {
            _serverLock.Release();
        }
    }

    private async Task StopServerAsync()
    {
        await _serverLock.WaitAsync();
        try
        {
            await StopServerLockedAsync();
        }
        finally
        {
            _serverLock.Release();
        }
    }

    private async Task StopServerLockedAsync()
    {
        if (_server is null) return;
        await _server.DisposeAsync();
        _server = null;
    }

    private async Task HandleInboundMessageAsync(MessageEvent message)
    {
        var config = Settings;
        if (!config.Enabled || _journal is null || _server is null) return;

        // 跳过机器人自身消息，避免自回环
        if (message.Sender.IsBot ||
            (!string.IsNullOrEmpty(message.SelfId) && message.Sender.Id == message.SelfId))
        {
            return;
        }

        if (message.IsDirect && !config.EnableDirectMessages) return;

        if (config.AllowedInstances.Count > 0 &&
            (string.IsNullOrWhiteSpace(message.InstanceId) ||
             !config.AllowedInstances.Contains(message.InstanceId, StringComparer.OrdinalIgnoreCase)))
        {
            return;
        }

        if (!message.IsDirect &&
            config.AllowedGroups.Count > 0 &&
            !config.AllowedGroups.Contains(message.Channel.Id, StringComparer.Ordinal))
        {
            return;
        }

        var protocolMessage = await ToProtocolMessageAsync(message);
        var frame = _journal.Append(protocolMessage, self: false, instanceId: message.InstanceId);
        await _server.BroadcastAsync(frame);
    }

    private async Task<ResultPayload> HandleOutboundActionAsync(
        IncomingSendAction action,
        CancellationToken ct)
    {
        if (_journal is null)
        {
            return new ResultPayload(false, Error: new ErrorPayload("not_ready", "连接器尚未就绪"));
        }

        var existingId = _journal.TryGetActionMessageId(action.Id);
        if (existingId is not null)
        {
            return new ResultPayload(true, new ResultData(existingId));
        }

        var instanceId = ResolveInstanceId(action.Conversation.ConversationId);
        if (string.IsNullOrWhiteSpace(instanceId))
        {
            return new ResultPayload(
                false,
                Error: new ErrorPayload("no_instance", "未找到可用的 ShiroBot 适配器实例，请先连接 QQ 适配器"));
        }

        var channel = action.Conversation.Kind == "private"
            ? Channel.Direct(action.Conversation.ConversationId)
            : Channel.Group(action.Conversation.ConversationId);

        var target = new ChannelReference(instanceId, channel);
        var plainSegments = ToShiroBotSegments(action.Segments, useMarkdown: false);
        if (plainSegments.Count == 0)
        {
            return new ResultPayload(
                false,
                Error: new ErrorPayload("empty_message", "待发送消息段为空"));
        }

        try
        {
            SentMessage sent;
            var markdownSegments = Settings.PreferMarkdownReply
                ? TryBuildMarkdownSegments(target, action.Segments)
                : null;

            if (markdownSegments is not null)
            {
                var outgoing = new OutgoingMessage
                {
                    Segments = markdownSegments,
                    AllowedFallbacks = MessageFallbackOptions.MarkdownAsText,
                };
                sent = await Context.Message.SendMessageAsync(target, outgoing, ct);
                if (!sent.IsSuccess)
                {
                    BotLog.Warning(
                        $"Markdown 回复发送失败（{sent.ErrorMessage ?? "unknown"}），自动回退纯文本重试。");
                    sent = await Context.Message.SendMessageAsync(target, plainSegments, ct);
                }
            }
            else
            {
                sent = await Context.Message.SendMessageAsync(target, plainSegments, ct);
            }

            if (!sent.IsSuccess)
            {
                return new ResultPayload(
                    false,
                    Error: new ErrorPayload("send_failed", sent.ErrorMessage ?? "ShiroBot 发送消息失败"));
            }

            var messageId = string.IsNullOrWhiteSpace(sent.MessageId)
                ? Guid.NewGuid().ToString("N")
                : sent.MessageId;

            var selfMessage = new ProtocolMessage(
                MessageId: messageId,
                Conversation: action.Conversation,
                Sender: new ProtocolUserRef(
                    Platform: action.Conversation.Platform,
                    UserId: PlatformBotUserId,
                    Nickname: string.IsNullOrWhiteSpace(Settings.BotNickname) ? "Agent" : Settings.BotNickname),
                Segments: action.Segments,
                SentAt: (sent.Timestamp ?? DateTimeOffset.UtcNow).ToUniversalTime().ToString("O"));

            var eventFrame = _journal.RecordAction(action.Id, selfMessage, instanceId);
            if (_server is not null)
            {
                await _server.BroadcastAsync(eventFrame, ct);
            }

            return new ResultPayload(true, new ResultData(messageId));
        }
        catch (Exception ex)
        {
            BotLog.Warning($"发送消息到 {instanceId}/{action.Conversation.ConversationId} 失败：{ex.Message}");
            return new ResultPayload(false, Error: new ErrorPayload("send_exception", ex.Message));
        }
    }

    private string? ResolveInstanceId(string conversationId)
    {
        var route = _journal?.ResolveRoute(conversationId);
        if (!string.IsNullOrWhiteSpace(route?.InstanceId))
        {
            return route.InstanceId;
        }

        if (!string.IsNullOrWhiteSpace(Settings.DefaultInstanceId))
        {
            return Settings.DefaultInstanceId.Trim();
        }

        return Context.GetAdapterInstances().FirstOrDefault()?.Id;
    }

    private async Task<ProtocolMessage> ToProtocolMessageAsync(MessageEvent message)
    {
        var platform = string.IsNullOrWhiteSpace(message.Platform) ? "qq" : message.Platform;
        var kind = message.Channel.Type switch
        {
            ChannelType.Direct => "private",
            ChannelType.Thread => "channel",
            _ => "group",
        };
        var role = message.Member?.Role switch
        {
            MemberRole.Owner => "owner",
            MemberRole.Admin => "admin",
            MemberRole.Member => "member",
            _ => null,
        };
        using var instance = string.IsNullOrEmpty(message.InstanceId) ? null : Context.UseInstance(message.InstanceId);
        var adapter = Context.GetAdapterExtension<IQGroupApi>();
        var groupTask = kind == "group" && adapter is not null &&
                        adapter.Capabilities.HasFlag(QGroupCapabilities.GroupInfo)
            ? ReadProfileAsync<QGroup>((platform, message.InstanceId, "group", message.Channel.Id, ""),
                async ct => await adapter.GetGroupInfoAsync(message.Channel.Id, cancellationToken: ct))
            : Task.FromResult<QGroup?>(null);
        var avatarUrl = message.Sender.AvatarUrl ?? message.Member?.User.AvatarUrl;
        var userTask = avatarUrl is null
            ? ReadProfileAsync((platform, message.InstanceId, kind, message.Channel.Id, message.Sender.Id),
                ct => Context.User.GetUserAsync(message.Sender.Id, ct))
            : Task.FromResult<User?>(null);
        await Task.WhenAll(groupTask, userTask);
        var group = await groupTask;
        var user = await userTask;
        var nickname = message.Member?.DisplayName ?? message.Sender.Name ?? user?.Name ?? message.Sender.Id;

        var segments = new List<ProtocolSegment>(message.Segments.Count);
        foreach (var seg in message.Segments)
        {
            switch (seg)
            {
                case TextSegment text:
                    segments.Add(new ProtocolSegment("text", Text: text.Text));
                    break;
                case MarkdownSegment markdown:
                    segments.Add(new ProtocolSegment("text", Text: markdown.Content));
                    break;
                case MentionSegment mention:
                {
                    var isBotMention =
                        !string.IsNullOrEmpty(message.SelfId) && mention.UserId == message.SelfId;
                    segments.Add(new ProtocolSegment(
                        "mention",
                        User: new ProtocolUserRef(
                            Platform: platform,
                            UserId: isBotMention ? PlatformBotUserId : mention.UserId,
                            Nickname: isBotMention ? "Agent" : mention.DisplayName)));
                    break;
                }
                case QuoteSegment quote:
                    segments.Add(new ProtocolSegment("quote", MessageId: quote.MessageId));
                    break;
                case ImageSegment img:
                    segments.Add(await ResolveMediaSegmentAsync("image", img, img.Summary, null, null));
                    break;
                case AudioSegment audio:
                    segments.Add(await ResolveMediaSegmentAsync("audio", audio, null, audio.Transcript, null));
                    break;
                case VideoSegment video:
                    segments.Add(await ResolveMediaSegmentAsync("video", video, null, null, null));
                    break;
                case FileSegment file:
                    segments.Add(await ResolveMediaSegmentAsync("file", file, null, null, file.FileSize));
                    break;
                default:
                    segments.Add(new ProtocolSegment("unknown", Raw: new { segmentType = seg.GetType().Name }));
                    break;
            }
        }

        return new ProtocolMessage(
            MessageId: message.MessageId,
            Conversation: new ProtocolConversationRef(
                Platform: platform,
                ConversationId: message.Channel.Id,
                Kind: kind,
                Name: group?.GroupName ?? message.Channel.Name ?? message.Channel.Id,
                MemberCount: group?.MemberCount is >= 0 ? group.MemberCount : null),
            Sender: new ProtocolUserRef(
                Platform: platform,
                UserId: message.Sender.Id,
                Nickname: nickname,
                PlatformRole: role,
                AvatarUrl: avatarUrl ?? user?.AvatarUrl),
            Segments: segments,
            SentAt: message.Timestamp.ToUniversalTime().ToString("O"),
            SupportsMarkdown: Settings.PreferMarkdownReply &&
                !string.IsNullOrEmpty(message.InstanceId) &&
                MarkdownCapabilities(new ChannelReference(message.InstanceId, message.Channel)) is not null);
    }

    private async Task<T?> ReadProfileAsync<T>(object key, Func<CancellationToken, Task<T?>> load)
        where T : class
    {
        if (_profiles.TryGetValue(key, out T? cached)) return cached;
        using var timeout = new CancellationTokenSource(TimeSpan.FromMilliseconds(800));
        T? value;
        try
        {
            value = await load(timeout.Token).WaitAsync(timeout.Token);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            // Optional adapter lookups must not prevent the inbound message from being forwarded.
            value = null;
        }
        _profiles.Set(key, value, new MemoryCacheEntryOptions
        {
            Size = 1,
            AbsoluteExpirationRelativeToNow = value is null ? TimeSpan.FromMinutes(1) : TimeSpan.FromMinutes(5),
        });
        return value;
    }

    private async Task<ProtocolSegment> ResolveMediaSegmentAsync(
        string kind,
        ResourceSegment resource,
        string? summary,
        string? transcript,
        long? declaredSize)
    {
        var resolvedUrl = resource.Uri;
        if (!IsDirectUrl(resolvedUrl) && !string.IsNullOrWhiteSpace(resource.ResourceId))
        {
            try
            {
                resolvedUrl = await Context.Message.GetResourceUrlAsync(resource.ResourceId);
            }
            catch (Exception ex)
            {
                BotLog.Warning($"解析 {kind} 资源下载链接失败（{resource.ResourceId}）：{ex.Message}");
            }
        }

        CachedMedia? cached = null;
        if (Settings.DownloadMedia && _mediaCache is not null && !string.IsNullOrWhiteSpace(resolvedUrl))
        {
            try
            {
                cached = await _mediaCache.DownloadAsync(
                    kind,
                    resolvedUrl,
                    resource.FileName,
                    Settings.MaxMediaDownloadMb,
                    Settings.MediaRetentionHours,
                    CancellationToken.None);
            }
            catch (Exception ex)
            {
                BotLog.Warning($"下载 {kind} 媒体缓存失败：{ex.Message}");
            }
        }

        var downloadUrl = cached is not null && _server is not null
            ? _server.MediaBaseUrl + cached.MediaId
            : (IsDirectUrl(resolvedUrl) ? resolvedUrl : null);

        return new ProtocolSegment(
            Type: "media",
            Kind: kind,
            MediaId: cached?.MediaId,
            Url: downloadUrl,
            SourceUrl: IsDirectUrl(resolvedUrl) ? resolvedUrl : null,
            FileName: cached?.FileName ?? resource.FileName,
            MimeType: cached?.MimeType,
            Size: cached?.Size ?? declaredSize,
            LocalPath: cached?.LocalPath,
            Summary: summary,
            Transcript: transcript);
    }

    private static bool IsDirectUrl(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        return Uri.TryCreate(value, UriKind.Absolute, out var uri) &&
               (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps || uri.IsFile);
    }

    private MessageCapabilities? MarkdownCapabilities(ChannelReference target)
    {
        try
        {
            var capabilities = Context.Message.GetMessageCapabilities(target);
            return capabilities.NativeFeatures.HasFlag(MessageFeatures.Markdown) ? capabilities : null;
        }
        catch
        {
            return null;
        }
    }

    private List<MessageSegment>? TryBuildMarkdownSegments(
        ChannelReference target,
        IReadOnlyList<ProtocolSegment> segments)
    {
        if (MarkdownCapabilities(target) is not { } capabilities) return null;

        var hasText = segments.Any(s => s.Type == "text" && !string.IsNullOrWhiteSpace(s.Text));
        if (!hasText)
        {
            return null;
        }

        var hasNonTextBody = segments.Any(s => s.Type != "text" && s.Type != "quote");
        if (hasNonTextBody && !capabilities.CanMixMarkdown)
        {
            return null;
        }

        var built = ToShiroBotSegments(segments, useMarkdown: true);
        return built.Count > 0 ? built : null;
    }

    private List<MessageSegment> ToShiroBotSegments(
        IReadOnlyList<ProtocolSegment> segments,
        bool useMarkdown)
    {
        var result = new List<MessageSegment>(segments.Count);
        var pendingText = new List<string>();

        void FlushText()
        {
            if (pendingText.Count == 0) return;
            var merged = string.Concat(pendingText);
            pendingText.Clear();
            if (string.IsNullOrEmpty(merged)) return;
            var plain = MarkdownSanitizer.ToPlainText(merged);
            if (useMarkdown && !string.IsNullOrWhiteSpace(merged))
            {
                result.Add(new MarkdownSegment(merged) { PlainTextFallback = string.IsNullOrEmpty(plain) ? merged : plain });
            }
            else
            {
                result.Add(new TextSegment(string.IsNullOrEmpty(plain) ? merged : plain));
            }
        }

        foreach (var seg in segments)
        {
            switch (seg.Type)
            {
                case "text" when !string.IsNullOrEmpty(seg.Text):
                    pendingText.Add(seg.Text);
                    break;
                case "mention" when seg.User is not null && !string.IsNullOrWhiteSpace(seg.User.UserId):
                    FlushText();
                    result.Add(new MentionSegment(seg.User.UserId) { DisplayName = seg.User.Nickname });
                    break;
                case "quote" when !string.IsNullOrWhiteSpace(seg.MessageId):
                    // QuoteSegment 保持顺序；不打断后续正文合并
                    result.Add(new QuoteSegment(seg.MessageId));
                    break;
                case "media" when !string.IsNullOrWhiteSpace(seg.MediaId ?? seg.Url ?? seg.LocalPath):
                {
                    FlushText();
                    var cachedPath = !string.IsNullOrWhiteSpace(seg.MediaId)
                        ? _mediaCache?.TryGet(seg.MediaId)?.LocalPath
                        : null;
                    var uri = cachedPath ?? seg.LocalPath ?? seg.Url!;
                    MessageSegment mediaSeg = seg.Kind switch
                    {
                        "image" => new ImageSegment(uri) { FileName = seg.FileName, Summary = seg.Summary },
                        "audio" => new AudioSegment(uri) { FileName = seg.FileName },
                        "video" => new VideoSegment(uri) { FileName = seg.FileName },
                        _ => new FileSegment(uri) { FileName = seg.FileName },
                    };
                    result.Add(mediaSeg);
                    break;
                }
            }
        }

        FlushText();
        return result;
    }
}
