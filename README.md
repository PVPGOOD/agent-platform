# Agent Platform

面向多人群聊与复杂任务的智能体编排平台。

## 核心架构

- **Progressive Skills & Independent Extensions** — 模块化按需技能与分层参考文档，系统安全边界保留主仓，按需技能与预设 MCP 清单支持从独立仓库 [agent-platform-extensions](https://github.com/PVPGOOD/agent-platform-extensions)（`skills-v*` / `mcp-v*`）分开检查、下载、验签应用与回滚。
- **Unified MCP & Tool Use** — 内置与外部审核 MCP 收敛至 `ToolHub` 懒加载运行时；经 `tool_discover` / `tool_call` 按需调用，并支持受限 `node:vm` 脚本编排（`tool_exec`）与大结果按需检阅。
- **Isolated Subagents** — `research` / `coding` 独立上下文与预算并发执行。
- **Prompt Cache Engine** — 统一前缀编排、多供应商断点与击穿预警。
- **Knowledge Base** — 统一检索官方入口（含官方文档 MCP）、精选 RSS 与历史回答，支撑一手取证与跨轮复用。
- **Memory, Data Ops & Observability** — 分层记忆、成本核算、轮次级执行树、冷盘无损归档、gzip 压缩导出/分批导入（适配 Cloudflare Tunnel 100 MB 限制与一键撤销回滚）以及独立 **运维**（`#ops`）磁盘管理页。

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
- 前端通过 Vite 热更新。后端通过 `backends/server/scripts/dev-watch.mjs`（带 `mtimeMs` 过滤的 `fs.watch` 热重启）监听服务端、共享包和契约源码，保存后自动重启，进行中的请求可能中断。仅启动后端可运行 `corepack pnpm dev:server`。离线或省流量开发可设 `EXTENSIONS_AUTO_CHECK=0` 关闭启动时的扩展自动检查。
- **相关文档**：[架构总览](docs/00-总览.md) · [开发规范](AGENTS.md) · [生产部署](deploy/README.md) · [独立扩展仓库](https://github.com/PVPGOOD/agent-platform-extensions) · [更新日志](CHANGELOG.md)

## 扩展生态

按需 Skills 与 MCP 插件都放在隔壁小仓库 [agent-platform-extensions](https://github.com/PVPGOOD/agent-platform-extensions) 里啦，主仓安心做底座，轻量又好维护：

- **主仓管底线**：安全边界、密钥托管、验签审核和插件运行时。
- **扩展仓管创意**：技能文档、MCP 目录和零依赖插件，推送 `skills-v*` / `mcp-v*` 就能独立发版更新。
- **控制台一键管**：左侧 **Skills** 和 **MCP 与工具** 可以分别检查、下载、应用和回滚。

```powershell
corepack pnpm test:regression --suite skills --skills-dir ..\agent-platform-extensions\skills
```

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
