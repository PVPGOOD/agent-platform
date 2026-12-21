---
name: patch-verification
kind: ondemand
resumeHint: 相对 path，用 edits:[{target,replacement}] 精确替换，保留用户改动。
agents: [coding.specialist]
title: 精确补丁与失败恢复
description: 修改现有源码、精确替换或处理补丁冲突时读取
---

1. 已知路径直接用 sandbox_read_file 核实目标与上下文，记录原有修改。定位最小复现命令和预期结果，有执行权限先复现；无执行权限时按已授权范围继续精确修复。
2. 单文件优先 sandbox_patch_file.edits，例如 {"path":"app/lib.js","edits":[{"target":"return oldValue;","replacement":"return newValue;"}]}。path 相对工作区根，不传 cwd。参数错误先核对字段，匹配失败仅回读目标片段再调整。使用唯一上下文并保留缩进、换行。unifiedDiff 只传该 path 对应的单个文件，保留 hunk 行数。新文件先确认不存在，再用 sandbox_write_file。
3. 多文件补丁仅在有对应 owner 执行权限、改动范围已确认且检查过全部路径时，在仓库 cwd 运行 `git apply --stat change.diff`、`git apply --check change.diff`，通过后再 `git apply change.diff`。拒绝越界和未请求的删除。失败先看当前 diff，回读冲突区并重新生成最小改动。不要覆盖用户改动或强制重置。
4. 核对变更范围和测试文件完整性。需要运行验证时按 workspace-verification 执行，区分已修改和已验证。
