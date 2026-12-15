# Agent Platform

面向多人群聊的 Agent 平台，基于 Node.js 24+、TypeScript 与 pnpm Monorepo 构建。

## 主要能力

- 多人群聊闭环：连接器接入、发言判断、持久化归档与投递恢复。
- 多供应商路由：支持 OpenAI、Anthropic、Google GenAI、DeepSeek、本地 Mock 与兼容网关，支持思考流、推理强度与缓存统计。
- 人设与流式分段：可配置主 Agent 人设、Few-Shot 语感片段及 `<msg>...</msg>` 实时分段气泡。
- 记忆与 MCP：跨会话用户长记忆、群记忆与 1h KV Cache 压缩；内置联网搜索、只读 GitHub MCP 与高并发 `research.dig` 子 Agent。

## 快速开始

需要 Node.js 24+ 与 Corepack，默认内置 Mock 连接器与模型，无需配置 API Key 即可体验：

```powershell
corepack pnpm install
corepack pnpm dev
```

启动后访问调试台 <http://127.0.0.1:5173>（服务端 API 位于 <http://127.0.0.1:3100>）。架构设计见 [docs/00-总览.md](docs/00-总览.md)，开发规范见 [AGENTS.md](AGENTS.md)。

生产发行包和静默更新见[生产安装说明](deploy/README.md)。

## 贡献者

感谢每一位为本项目贡献代码、反馈问题的朋友。

<a href="https://github.com/PVPGOOD/agent-platform/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PVPGOOD/agent-platform" alt="贡献者" />
</a>

## 协议

[Apache License 2.0](./LICENSE)
