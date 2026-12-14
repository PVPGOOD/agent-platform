# ShiroBot QQ 连接器插件

将 [ShiroBot](https://github.com/ShirokaProject/ShiroBot)（支持 QQ Milky / OneBot / Lagrange / 官方适配器等）接入 `agent-platform` 的单文件插件，完整实现 `agent-platform` v1 连接器 WebSocket 协议（握手认证、单调事件序、断点续传、出站动作幂等与分段消息投递）。

## 环境要求

- .NET 11 SDK (`net11.0`)
- ShiroBot 1.0.6+

## 构建与安装

```bash
cd connectors/shirobot-connector
dotnet build -c Release
```

构建完成后，将生成的单文件插件 DLL 复制到 ShiroBot 宿主的 `plugins/` 目录：

```text
bin/Release/net11.0/ShirobotConnector.dll  ->  <ShiroBot>/plugins/ShirobotConnector.dll
```

启动 ShiroBot 后，可在 Dashboard 的插件配置中调整：

- **监听地址**：默认 `http://127.0.0.1:3102/ws/`
- **认证 Token**：默认 `local-development-only`（生产环境请改为随机强密钥）
- **连接器 ID**：默认 `shirobot-qq`
- **群白名单 / 适配器实例白名单 / 私聊开关**：按需限制转发范围

## 连接 Agent Platform

在 `agent-platform` 启动后端时指定连接器地址与 Token：

```powershell
$env:CONNECTOR_URL="ws://127.0.0.1:3102/ws"
$env:CONNECTOR_TOKEN="local-development-only"
corepack pnpm dev:server
```

连接成功后，在 QQ 群中 `@机器人`、回复机器人消息、发送 `/ask ...` 或直接私聊即可触发 `agent-platform` 回答；普通群聊消息会静默归档用于上下文理解。
