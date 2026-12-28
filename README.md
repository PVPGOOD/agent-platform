# Agent Platform

面向多人群聊与复杂任务的智能体编排平台。

## 核心架构

- **Single-Stage Main Loop & Isolated Subagents** — 主 Agent（`chat.main`）单阶段流式直出，按需并发派发 `research.agent`（联网调研 / 只读 GitHub）与 `coding.specialist`（受控工作区 / Docker 沙箱工程）；配合 `system.guard`（工具守卫）、`system.router`（轻量路由）与 `system.memory`（后台记忆整理）。
- **Progressive Skills & Independent Extensions** — 系统与按需技能、预设 MCP 清单及扩展插件已外置至独立仓库 [agent-platform-extensions](https://github.com/PVPGOOD/agent-platform-extensions)（`skills-v*` / `mcp-v*`），由控制台分别检查、下载、验签热重载与自动回滚；主仓保留安全边界、密钥托管与通用宿主运行时（`@agent-platform/tools/host`）。
- **Unified ToolHub & Code Mode** — 内置与外部已审核 MCP 收敛至 `ToolHub` 懒加载运行时，经 `tool_discover` / `tool_call` 按需调用；子 Agent 支持受限 `node:vm` 异步脚本编排（`tool_exec`），大结果自动落盘至 `ToolArtifactStore` / `.data/research/` 供精确检索与跨轮复用。
- **Memory & Compact** — 按作用域与层级隔离的长期记忆、滚动话题摘要与混合检索，配合 `canReadMemory()` 读路径防火墙与 `SteeringChannel` 中断唤醒总线。
- **Prompt Cache Engine** — 所有出站请求经 `@agent-platform/models` 统一执行倒金字塔排布、脱敏哈希分片键、多供应商显式/隐式缓存断点与击穿预警（`evaluateCacheAlerts`）。
- **Security, Data Ops & Observability** — Better Auth 单管理员登录、统一 `/api/*` 守卫、安全审计与 Webhook 告警；执行链路决策与 Subagent 历程视图、7 大逻辑域在线快照、冷盘无损归档（`.jsonl.br`）、gzip 压缩导出/分批导入（一键撤销）与独立 **运维**（`#ops`）磁盘管理页。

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
- 前端通过 Vite 热更新；后端通过 `backends/server/scripts/dev-watch.mjs`（`fs.watch` + `mtimeMs` 过滤与防抖）监听服务端、共享包与契约源码，保存后自动重启。仅启动后端可运行 `corepack pnpm dev:server`。离线或省流量开发可设 `EXTENSIONS_AUTO_CHECK=0` 关闭启动时的扩展自动检查。
- **相关文档**：[架构总览](docs/00-总览.md) · [Agent 与 Subagent 联动](docs/01-Agent与Subagent联动.md) · [项目结构](docs/05-项目结构与技术栈.md) · [测试与回归](docs/06-测试与回归.md) · [开发规范](AGENTS.md) · [安全策略](SECURITY.md) · [生产部署](deploy/README.md) · [独立扩展仓库](https://github.com/PVPGOOD/agent-platform-extensions) · [待办规划](docs/roadmap/TODO.md) · [更新日志](CHANGELOG.md)

## 扩展生态

按需 Skills 与 MCP 插件托管在独立仓库 [agent-platform-extensions](https://github.com/PVPGOOD/agent-platform-extensions)，主仓保持底座轻量清晰：

- **主仓管底线**：安全边界、密钥托管、验签审核、声明式宿主 UI 与插件运行时。
- **扩展仓管内容**：技能文档、MCP 目录和插件，推送 `skills-v*` / `mcp-v*` 即可独立发版更新。
- **控制台一键管**：左侧 **Skills**（`#skills`）和 **MCP 与工具**（`#tools`）分别支持检查、下载、应用和回滚。

```powershell
corepack pnpm test:regression --suite skills --skills-dir ..\agent-platform-extensions\skills
```

## 测试与回归

```powershell
corepack pnpm check            # 离线构建、类型检查与全部单元/集成测试
corepack pnpm test:regression  # 真实模型 + 隔离 WS 连接器行为回归
```

回归套件覆盖 `basic / persona / tools / research / group / leakage / skills / memory`，报告记录工具调用、决策链路、输入缓存/消耗与输出质量，支持隔离运行与基线对比；详见 [测试与回归](docs/06-测试与回归.md)。

## 技术栈

- **运行时与包管理**：Node.js 24+、Corepack（pnpm Monorepo）、TypeScript（strict, ESM）
- **后端与存储**：Fastify、WebSocket、SQLite（`node:sqlite` WAL + FTS5 + `sqlite-vec`）、Better Auth + Kysely
- **前端调试台**：React、Vite（含 xterm.js、highlight.js、DOMPurify 按需加载）
- **代码工作区与沙箱**：宿主机受控 Git 工作区 / Docker（1C1G Alpine Linux）
- **出图引擎**：ELK.js + `@resvg/resvg-wasm`（免 Chromium）

## 贡献者

<a href="https://github.com/PVPGOOD/agent-platform/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PVPGOOD/agent-platform" alt="贡献者" />
</a>

## 协议

[Apache License 2.0](./LICENSE)
