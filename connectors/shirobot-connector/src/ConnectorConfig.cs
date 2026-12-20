using ShiroBot.SDK.Config;

namespace AgentPlatform.ShirobotConnector;

[ConfigModel]
public sealed class ConnectorConfig
{
    [ConfigField(
        "是否启用 Agent Platform 连接器插件。",
        Label = "启用连接器",
        Type = "boolean",
        Group = "connection",
        GroupLabel = "连接设置",
        GroupOrder = 10,
        Order = 10)]
    public bool Enabled { get; set; } = true;

    [ConfigField(
        "WebSocket 监听地址（HttpListener 前缀，需以 / 结尾），例如 http://127.0.0.1:3102/ws/。Agent Platform 的 CONNECTOR_URL 对应填 ws://127.0.0.1:3102/ws。",
        Label = "监听地址",
        Placeholder = "http://127.0.0.1:3102/ws/",
        Group = "connection",
        GroupLabel = "连接设置",
        GroupOrder = 10,
        Order = 20)]
    public string ListenUrl { get; set; } = "http://127.0.0.1:3102/ws/";

    [ConfigField(
        "连接器认证密钥，需与 Agent Platform 环境变量 CONNECTOR_TOKEN 一致。",
        Label = "认证 Token",
        Placeholder = "local-development-only",
        Group = "connection",
        GroupLabel = "连接设置",
        GroupOrder = 10,
        Order = 30)]
    public string Token { get; set; } = "local-development-only";

    [ConfigField(
        "稳定的连接器标识 ID，用于 Agent Platform 归档会话与断点续传水位，修改后将视为新连接器。",
        Label = "连接器 ID",
        Placeholder = "shirobot-qq",
        Group = "connection",
        GroupLabel = "连接设置",
        GroupOrder = 10,
        Order = 40)]
    public string ConnectorId { get; set; } = "shirobot-qq";

    [ConfigField(
        "仅转发指定适配器实例的消息（留空表示接收全部适配器实例）。",
        Label = "适配器实例白名单",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 10)]
    public List<string> AllowedInstances { get; set; } = [];

    [ConfigField(
        "主动发消息且会话尚未记录来源实例时的默认适配器实例 ID（留空则自动选用首个在线实例）。",
        Label = "默认适配器实例",
        Placeholder = "留空自动选择",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 20)]
    public string DefaultInstanceId { get; set; } = "";

    [ConfigField(
        "生效的群列表（留空表示转发所有群消息）。",
        Label = "群白名单",
        Type = "groups",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 30)]
    public List<string> AllowedGroups { get; set; } = [];

    [ConfigField(
        "是否将私聊消息转发给 Agent Platform。",
        Label = "转发私聊消息",
        Type = "boolean",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 40)]
    public bool EnableDirectMessages { get; set; } = true;

    [ConfigField(
        "回写到 Agent Platform 归档中的机器人显示名称。",
        Label = "机器人昵称",
        Placeholder = "Agent",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 50)]
    public string BotNickname { get; set; } = "Agent";

    [ConfigField(
        "声明给 Agent Platform 的单条文本最大字符数。",
        Label = "最大文本长度",
        Min = 500,
        Max = 20000,
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 60)]
    public int MaxTextLength { get; set; } = 4500;

    [ConfigField(
        "当目标适配器支持原生 Markdown 时，优先使用 Markdown 渲染回复；若目标不支持或发送失败，自动回退为纯文本。",
        Label = "优先使用 Markdown 回复",
        Type = "boolean",
        Group = "routing",
        GroupLabel = "消息路由",
        GroupOrder = 20,
        Order = 70)]
    public bool PreferMarkdownReply { get; set; } = true;

    [ConfigField(
        "是否自动将收到的图片、音频、视频与文件下载到本地缓存目录，并提供稳定下载接口（防止 QQ 临时资源链接过期）。",
        Label = "自动下载媒体文件",
        Type = "boolean",
        Group = "media",
        GroupLabel = "媒体与文件",
        GroupOrder = 30,
        Order = 10)]
    public bool DownloadMedia { get; set; } = true;

    [ConfigField(
        "单个图片/音频/视频/文件允许下载的最大体积（MB）。",
        Label = "单文件大小上限 (MB)",
        Min = 1,
        Max = 100,
        Group = "media",
        GroupLabel = "媒体与文件",
        GroupOrder = 30,
        Order = 20)]
    public int MaxMediaDownloadMb { get; set; } = 100;

    [ConfigField(
        "本地媒体缓存保留时长（小时），超期文件会在新文件写入时自动清理。",
        Label = "缓存保留时长 (小时)",
        Min = 1,
        Max = 720,
        Group = "media",
        GroupLabel = "媒体与文件",
        GroupOrder = 30,
        Order = 30)]
    public int MediaRetentionHours { get; set; } = 72;
}
