# Agent Platform

面向多人群聊的智能体平台，支持多模型路由、分层记忆、渐进式 Skills 与隔离沙箱执行。

## 主要能力

- **多人群聊闭环**：连接器接入、发言判断、持久化归档与投递恢复。
- **多供应商路由**：OpenAI、Anthropic、Gemini、DeepSeek 与兼容网关，支持思考流与缓存统计。
- **分层记忆设计**：个人长期记忆、群短记忆与上下文自动压缩。
- **人设与渐进式 Skills**：支持 `system_skills`、流式分段与按需 `skills_read` 加载。
- **子 Agent 与内置 MCP**：调研与沙箱工程隔离执行，结果按需检索。

## 技术栈

- **运行时与包管理**：Node.js 24+、Corepack（pnpm Monorepo）、TypeScript
- **后端与存储**：Fastify、WebSocket、SQLite（WAL）
- **前端调试台**：React、Vite
- **隔离沙箱**：Docker（Alpine Linux）

## 快速开始

```powershell
corepack pnpm install
corepack pnpm dev
```

- **调试台**：<http://127.0.0.1:5173>
- **服务端**：<http://127.0.0.1:3100>
- **相关文档**：[架构总览](docs/00-总览.md) · [开发规范](AGENTS.md) · [生产部署](deploy/README.md)

## 贡献者

<a href="https://github.com/PVPGOOD/agent-platform/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PVPGOOD/agent-platform" alt="贡献者" />
</a>

## 协议

[Apache License 2.0](./LICENSE)
