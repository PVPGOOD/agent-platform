# ASCII 架构图模板

聊天终端（QQ / 控制台）对纯文本等宽框图兼容性最好，优先使用 `+--+` / `|` / `-->` 或 `┌──┐` 绘制：

## 1. 分层架构图
```text
+-------------------------------------------------------+
|                Client / Connector Layer               |
|         (Web Console / QQ Bot / Mock Connector)       |
+---------------------------+---------------------------+
                            | HTTP / WebSocket
                            v
+-------------------------------------------------------+
|                 Server & Orchestration                |
|    (Fastify Routes / PlatformRuns / AgentRunner)      |
+-------------+---------------------------+-------------+
              |                           |
              v                           v
+---------------------------+ +-------------------------+
|    Tools & Subagents      | |   Storage (SQLite WAL)  |
| (Research / Coding / MCP) | | (Archive/Memory/Runs)   |
+---------------------------+ +-------------------------+
```

## 2. 数据流 / 流水线图
```text
Inbound Msg --> [Archive & Dedup] --> [Context Assembly] --> [LLM + Tools]
                                                                 |
                                           +---------------------+---------------------+
                                           v                                           v
                                  [Research Subagent]                         [Coding Subagent]
                                  (Web / Workspace RO)                        (Sandbox Patch/PR)
```
