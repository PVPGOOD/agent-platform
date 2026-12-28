# 01 · Agent 与 Subagent 联动

> 本篇是平台架构的核心：说明 **主 Agent、正交子 Agent、内部轻量 Agent 如何分工、派发、中断唤醒、共享预算与隔离工具权限**。具体工具清单、超时与预算参数以 `packages/domains/src/` 与 `packages/core/src/agents/` 为准。

## 角色拓扑（6 个注册 Agent）

```text
                        ┌──────────────────────┐
                        │    system.router     │  (内部/轻量)
                        │ 意图/话题/场景页路由  │
                        └──────────┬───────────┘
                                   │ 路由提示 (动态尾部)
                                   v
┌──────────────────────────────────────────────────────────────────────┐
│                         chat.main (主 Agent)                         │
│  · 维护连续语境, 单阶段带人设流式直出                                │
│  · 直接持有: 会话/记忆/研究库回查、Skills、Artifact、子任务调度、        │
│    send_message、ask_question、tool_discover/tool_call (含 platform)  │
└──────┬──────────────────────────┬──────────────────────────┬─────────┘
       │ agent_delegate /         │ agent_delegate /         │ 后台非阻塞
       │ agent_resume             │ agent_resume             │ (不阻断对话)
       v                          v                          v
┌──────────────────┐     ┌────────────────────┐     ┌──────────────────┐
│  research.agent  │     │ coding.specialist  │     │  system.memory   │
│   (只读调研)      │     │  (工作区与沙箱)     │     │ (记忆/压缩/归纳)  │
│ · 联网/抓取/资讯  │     │ · 拉仓/拓扑/调用链  │     │ · 严格单行 JSONL │
│ · 只读 GitHub    │     │ · 补丁/测试/开 PR  │     │ · session_digests│
│ · 全量落盘研究库  │     │ · Host / Alpine    │     │ · Playbook 经验  │
└────────┬─────────┘     └─────────┬──────────┘     └──────────────────┘
         │                         │
         └────────────┬────────────┘
                      │ member 发起的工具调用 (按提出者角色判定)
                      v
             ┌─────────────────┐
             │  system.guard   │  (内部/安全, fail-closed)
             │ 仅看契约与参数   │
             └─────────────────┘
```

## 联动时序（派发 → 协作 → 唤醒 → 收尾）

```text
用户 ──▶ chat.main ──(1. 可选阶段回复 send_message)──▶ 用户
            │
            ├──(2. agent_delegate / agent_resume)──▶ 子 Agent (独立上下文)
            │                                            │
            │    ┌──(3. 执行期: ToolHub + tool_exec)─────┤
            │    │   · 大结果落盘 ToolArtifactStore       │
            │    │   · 联网原文永久落盘 .data/research/   │
            │    │   · research_checkpoint 记阶段成果     │
            │    │                                       │
            │    ▼ (SteeringChannel: info / interrupt)   │
            │   主 Agent 接收:                            │
            │   · worker_milestone (里程碑/成本压力)       │
            │   · user_steer       (同用户运行中补充)      │
            │   · worker_done      (完成交付 / 证据索引)   │
            │                                            │
            ├──(4. 调度控制)─▶ agent_status / agent_compact / agent_pause
            │                  agent_finalize / agent_destroy
            │
            └──(5. 汇总回答)──▶ 用户 (必要时直接 research_read / artifact_read 回查)
```

### 核心联动规则

- **无常驻子进程**：子任务以单次执行为单位，SQLite 持久化有界交接快照与证据索引；同一会话、同一发起人已交付的任务可通过 `agent_resume` 续接，失败不覆盖上一次成功交接。等待子任务期间，主 Agent 通过 `LiveRun` 释放调度位，事件到达后再恢复调度。
- **异步唤醒总线（`SteeringChannel`）**：运行中统一传递 `user_steer`、`worker_milestone`、`worker_done`、`verify_diff` 四类强类型事件，区分 `info`（被动吸收）与 `interrupt`（立即唤醒主 Agent，如 `research_checkpoint(handoff=true)`）。
- **成本与预算传递**：子任务不继承主上下文，仅接收派单与所需引用；同一 Run 内同一子会话的重试与续接共用软预算，父取消/超时透传给全部子调用。`agent_compact` 只精简活动子任务较早的工具正文，不重置预算或触发主会话压缩。
- **追问与取证分离**：优先复用已有对话与 `.data/research/` 本地证据回查；仅在缺失关键证据、需重新验证或需实时数据时再派 `research.agent`。
- **方向澄清**：需求宽泛且上下文不足以确定方向时，主 Agent 用 `ask_question` 暂存编号选项，等待原提问人回复序号后继续。
- **观测视图**：控制台工作台右侧的 `ExecutionInspector`（`TraceTimeline` + `SubagentJourneyStrip`）按父子链路展示每轮决策类型、工具字节与 Subagent 阶段耗时/用量/缓存命中率。

## `ToolHub`：统一懒加载与沙箱脚本编排

所有工具（进程内工具、内置 MCP、外部/扩展 MCP）统一收敛至 `ToolRegistry` 与 `ToolHub`，保持模型 `tools[]` 前缀固定不击穿缓存：

```text
进程内工具 ────────────┐
内置 MCP (search/sandbox)─┼─▶ ToolRegistry (Schema / 角色 / Scope / 守卫 / 审计)
扩展与外部已审核 MCP ──┘           │
                                   ▼
                        ToolHub 懒加载元工具
                          ├── tool_discover  按需查签名
                          ├── tool_call      执行单次授权调用
                          └── tool_exec      子 Agent 受限 node:vm 脚本编排
                                             (内存过滤/并发, 内调仍走全链路)
                                   │
                                   ▼
             ToolArtifactStore (当轮落盘 + artifact_grep / read)
             .data/research/   (跨轮研究库 + research_search / read)
```

- **权限不降级**：`tool_exec` 内的每次工具调用依然完整经过角色、Schema、守卫、预算与审计校验。
- **防膨胀落盘**：超过阈值的结构化返回自动落盘，只把 `artifactId` 与去噪摘要返回上下文；需要细节时按需定点检索与读取。

## `coding.specialist` 工作区与沙箱边界

| 模式 | 环境 | 隔离与权限边界 |
| --- | --- | --- |
| **宿主机模式（`host`，默认）** | 本机 `git` / `node` + 受控工作目录 | 免 Docker；`realpath` 防越界/符号链接逃逸；自由命令 `sandbox_host_exec` 仅限 `owner` |
| **容器模式（`docker`）** | 1C1G 非 root Alpine 容器 + 持久化卷 | `sandbox_exec` 严格只在容器内运行、绝不降级宿主机，仅限 `owner` |

- **结构化优先**：拉仓、目录拓扑、调用链、Git 洞察、文件读写补丁、安全解压（`sandbox_extract_archive`）与架构图渲染（`sandbox_render_diagram`）在两种模式下均提供无 Shell 的结构化实现。
- **开 PR 边界**：`sandbox_git_pr` 仅开放给 `admin / owner`，禁止直推 `main`/`master`；服务端加密 GitHub Token 仅瞬态注入。
- **附件与工作台**：非图片附件与超大图片存入工作区，只把元信息与相对路径交给主模型并由 `coding.specialist` 处理；控制台提供目录浏览、安全预览与交互式终端。

## 扩展与平台管理边界

- **扩展生态**：可插拔联网/资讯/GitHub/官方文档等 MCP 插件与 Skills 托管于独立仓库 `agent-platform-extensions`，经 `ExtensionManager` 验签热重载与回滚；上游契约变更时撤销授权重审，插件自定义界面由宿主 `McpUiRenderer` 声明式承载。
- **平台管理（`platform` 组）**：仅向 `chat.main` 按需暴露（子 Agent 不继承）；高风险变更只生成服务端提案，需原发起人一次性确认码执行。
