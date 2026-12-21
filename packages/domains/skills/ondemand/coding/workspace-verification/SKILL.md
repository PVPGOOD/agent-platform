---
name: workspace-verification
kind: ondemand
resumeHint: 同一相对 cwd 复跑原命令，核对真实退出码，未执行明确说明。
agents: [coding.specialist]
title: 运行测试与验证结果
description: 运行构建、复现失败、验证补丁或处理测试目录与退出码时读取
---

1. 核对 commandExecution.authorized 和 tool。仅 owner 可用对应模式的 exec，不跨模式重试。无权限时仍可完成获准的结构化读写，回读变更并说明未运行的检查。
2. 保留复现时的相对 cwd 和命令。例如项目位于 app/，用 {"cwd":"app","command":"node test.cjs"}；根目录省略 cwd。找不到入口时核对实际路径，修正目录后再试。不要同时在命令和 cwd 拼接项目目录。
3. 修复后原样复跑失败用例，再按项目要求验证相关范围。保留真实 exitCode，不在命令后追加会掩盖失败的 echo。报告命令、目录、退出码和关键输出。超时、缺依赖和断言失败分别说明。输入未变且已通过就停止。
