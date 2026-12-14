# 待实现规划（Roadmap）

> 本目录存放**尚未实现**的功能规划与设计草案，与 `docs/` 根目录的长期架构文档隔离。功能落地后，将核心边界回写到对应长期文档并从此处移除。

## 近期计划

1. **受控工作区执行工具（`workspace_exec`）**
   - 为 Agent 提供隔离本地工作区（如 `.data/agent-workspace/`），允许白名单直调基础命令（`git`、`curl`、`node`），禁用 shell 注入与路径穿越，剥离宿主密钥环境变量。
   - 支撑 `git clone --bare --filter=blob:none` / `git pull` 本地仓库镜像与全量 commit 离线分析。
2. **联网搜索增强与资讯引擎**
   - 详见 [搜索与资讯引擎](搜索与资讯引擎.md)：
     - 阶段 1：`web_search` 必填 `scope` + `timeRange`（东八区换算）与子 Agent 时间锚定；
     - 阶段 2：统一 `InfoSourceAdapter` + SQLite 资讯库 + 首期 RSS（如 Hacker News）；
     - 阶段 3：多平台信息源适配器（如 Bilibili 动态）。

## 远期方向

- **周期与条件调度**：定时任务、webhook 唤醒与条件台账持久化恢复。
- **代码执行器隔离与 LSP 校验**：沙盒化代码运行与语言服务器校验。
- **本地模型与向量检索**：按需接入本地推理端点与本地 embedding 语义召回。
