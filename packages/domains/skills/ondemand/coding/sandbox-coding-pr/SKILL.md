---
name: sandbox-coding-pr
kind: ondemand
agents: [coding.specialist]
title: 沙箱编程、测试与 GitHub PR
description: 仅在明确要求准备特性分支或提交 PR 时读取，普通本地修复不使用
---

# 工作区与沙箱编程、测试与 GitHub PR

## 按授权范围执行，未授权推送时停止在本地验证

1. **特性分支准备**：
   - 调用 `sandbox_git_prepare(cwd, repo?, branch)` 基于最新远端基准分支切出特性分支（如 `feat/...`、`fix/...`，严禁 `main`/`master`）。
2. **上下文精确定位与阅读**：
   - 先 `sandbox_repo_topology` 建全局认知，再用 `sandbox_code_inspect` 精确定位符号与引用，最后用 `sandbox_read_file` 阅读待改文件及周边契约与测试。
3. **原子修改与实测验证**：
   - 优先使用 `sandbox_patch_file` 做精确补丁；新文件用 `sandbox_write_file`。
   - 改完后若当前为 `owner` 且具备对应 exec 工具，按运行模式调用宿主 exec（`sandbox_host_exec`）或容器 exec（`sandbox_exec`）运行项目对应的 `format:check` / `build` / `typecheck` / `test`，核实退出码与真实输出；未实际执行的检查绝不声称通过。
4. **提交、推送与开 PR**：
   - 确认工作区无多余临时文件后，调用 `sandbox_git_pr(cwd, title, body, commitMessage)`（详细检查清单见 `sandbox-coding-pr/testing-and-pr-checklist.md`）。

## 按需参考文档（References）

- `sandbox-coding-pr/testing-and-pr-checklist.md`：PR 描述模板、Conventional Commits 规范与常见验证命令
