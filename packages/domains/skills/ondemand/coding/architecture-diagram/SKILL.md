---
name: architecture-diagram
kind: ondemand
agents: [chat.main, coding.specialist]
title: 架构与调用链出图（ELK.js + Skia）
description: 用户要求画仓库架构图、Provider 路由/收束图或函数调用链 PNG 并发送到会话时使用：指导主 Agent 正确派发 coding.specialist(plan="assessment")，以及子 Agent 用 sandbox_render_diagram + sandbox_export_file 收束出图。
---

用于生成高清亮色 PNG 架构图 / 调用链图并回传到当前会话。**不要**用 shell 反复 dump 大段源码，**不要**虚构未读取的类或调用关系。

## 1. 主 Agent（`chat.main`）派发规则
- `chat.main` 没有 `sandbox_*` 工具，涉及仓库架构图、调用链图或 PNG 导出时，必须派发或恢复 `coding.specialist`。
- 派发或 `agent_resume` 时使用 **`plan: "assessment"`**（或 `repair`）；**切勿**用 `plan: "inventory"`（`inventory` 会隐藏 `sandbox_render_diagram` 与 `sandbox_export_file`）。
- 若子任务已核实完结构，恢复时明确让它复用 `resumedCoding` 的 `cwd`/`HEAD`/已读文件，直接调用 `sandbox_render_diagram` + `sandbox_export_file`。

## 2. 子 Agent（`coding.specialist`）收束出图流程
1. **定位与核实（尽量并发）**：
   - 未缓存先 `sandbox_git_prepare({ repo, cwd })`（只读省略 `branch`）。
   - 用 `sandbox_repo_topology` + `sandbox_call_graph` + 少量精准 `sandbox_read_file` 核实入口类、收束中心、关键方法签名与 `file:line` 锚点。
2. **渲染 PNG（`sandbox_render_diagram`）**：
   - 写入 `outputs/*.png`，默认 `theme: "light"`。
   - 展示**全仓/多模块架构**时传 `groups`（如入口/宿主、核心协调与收束、平行平台模块、基础设施），并在每个 group 内显式设置 `direction`：
     - `"LR"`：平行并列组件（如多个平台 Provider、同级适配器或工具）。
     - `"TB"`：递进调用链（如入口 → 协调 → 执行 → 回传）。
   - 展示**单个函数或模块细节**时可省略 `groups`（自动切到左侧目录树 + 右侧调用链 + 底部源码卡片）。
   - 为关键节点填写 `kind`（`class`/`interface`/`fn`/`method`/`module`/`file`）、`signature`（跨语言参数与返回类型）、`sublabel`（职责短句）、`location`（`path/to/File.ext:line`）；给真正的收束中心标 `role: "hub"`（渲染器会自动高亮并标注 `↓in ↑out` 扇入/扇出）。
3. **回传会话（`sandbox_export_file`）**：
   - 渲染完成后立刻调用 `sandbox_export_file({ path: "outputs/<name>.png", kind: "image", sendToChat: true })`，核对返回 `sentToChat: true` 与 `mediaId` 再汇报完成。
   - 若发送失败或缺少媒体通道，如实说明 `sendError`，不要声称图片已发出。
