# Agent Platform

面向多人群聊的智能体平台，支持多模型路由、分层记忆、渐进式 Skills、内置 MCP 与隔离沙箱执行。

## 主要能力

- **多人群聊闭环**：连接器接入、多用户并发焦点协调、持久化归档与投递恢复。
- **多供应商路由与速率统计**：OpenAI、Anthropic、Gemini、DeepSeek 与兼容网关，支持思考流、首字延迟（TTFT）、`tok/s` 速率与缓存命中统计。
- **256k 上下文与分层记忆**：个人长期记忆、群话题记忆、Token 阈值压缩及契约升级自动 Compact。
- **默认配置自动同步与一键恢复**：`skills/system` 人设、Subagent 预算与 MCP 工具默认配置解耦，升级开箱即用，支持一键恢复默认与遗留数据扫描清理。
- **子 Agent 与内置 MCP**：`research`（联网搜索 / 网页抓取 / 资讯 / GitHub 只读）与 `coding`（宿主机 Git 工作区 / Docker 沙箱编程与开 PR）隔离执行。
- **调试台与诊断接口**：工作台、统一执行详情追踪、用量统计与 `GET /api/v1/diagnostics/recent` 调试接口。

## 下载与安装（推荐）

直接下载对应平台的最新稳定发行包（需本机安装 **Node.js 24+**）：

- **Windows**：[64位（推荐）](https://github.com/PVPGOOD/agent-platform/releases/latest/download/agent-platform-windows-x64.tar.gz)
- **macOS**：[Apple M 芯片（推荐）](https://github.com/PVPGOOD/agent-platform/releases/latest/download/agent-platform-macos-arm64.tar.gz) | [Intel 芯片](https://github.com/PVPGOOD/agent-platform/releases/latest/download/agent-platform-macos-x64.tar.gz)
- **Linux**：[64位（推荐）](https://github.com/PVPGOOD/agent-platform/releases/latest/download/agent-platform-linux-x64.tar.gz)
- **校验与历史版本**：[`SHA256SUMS`](https://github.com/PVPGOOD/agent-platform/releases/latest/download/SHA256SUMS) | [全部 Releases](https://github.com/PVPGOOD/agent-platform/releases) | [更新日志](CHANGELOG.md)

下载对应压缩包与 `SHA256SUMS` 校验后解压，按 [生产部署指南](deploy/README.md) 执行 `node deploy/install.mjs <安装目录>` 即可启用托管自动更新。

## 本地开发

```powershell
corepack pnpm install
corepack pnpm dev
```

- **调试台**：<http://127.0.0.1:5173>
- **服务端**：<http://127.0.0.1:3100>
- **相关文档**：[架构总览](docs/00-总览.md) · [开发规范](AGENTS.md) · [生产部署](deploy/README.md) · [更新日志](CHANGELOG.md)

## 技术栈

- **运行时与包管理**：Node.js 24+、Corepack（pnpm Monorepo）、TypeScript
- **后端与存储**：Fastify、WebSocket、SQLite（WAL）
- **前端调试台**：React、Vite
- **代码工作区与沙箱**：宿主机受控 Git 工作区 / Docker（Alpine Linux）

## 贡献者

<a href="https://github.com/PVPGOOD/agent-platform/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PVPGOOD/agent-platform" alt="贡献者" />
</a>

## 协议

[Apache License 2.0](./LICENSE)
