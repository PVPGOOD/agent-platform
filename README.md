# Agent Platform

面向多人群聊与复杂任务的智能体编排平台。

## 核心架构

- **Progressive Skills** — 模块化外置指令与分层参考文档，按角色隔离作用域、同轮去重按需加载，默认配置随升级自动同步。
- **Unified MCP & Tool Use** — 内置与外部审核 MCP 收敛至 `ToolHub` 懒加载运行时；经 `tool_discover` / `tool_call` 按需调用，并支持受限 `node:vm` 脚本编排（`tool_exec`）与大结果按需检阅。
- **Isolated Subagents** — `research` / `coding` 独立上下文与预算并发执行。
- **Prompt Cache Engine** — 统一前缀编排、多供应商断点与击穿预警。
- **Knowledge Base** — 统一检索官方入口（含官方文档 MCP）、精选 RSS 与历史回答，支撑一手取证与跨轮复用。
- **Memory & Observability** — 分层记忆、成本核算与轮次级执行树。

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
- 前端通过 Vite 热更新。后端通过 `tsx watch` 监听源码、共享包、契约和技能，保存后自动重启，进行中的请求可能中断。仅启动后端可运行 `corepack pnpm dev:server`。如果系统文件事件不可靠，可在启动前设置 `CHOKIDAR_USEPOLLING=1` 和 `CHOKIDAR_INTERVAL=750` 启用轮询。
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
