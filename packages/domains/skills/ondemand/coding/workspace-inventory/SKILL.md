---
name: workspace-inventory
kind: ondemand
resumeHint: 仅取指定范围的名称和类型，根目录 cwd="."，无需读正文。
agents: [coding.specialist]
title: 工作区目录与文件清单
description: 列目录直接用 sandbox_repo_topology(cwd=".",maxDepth=1)，只取名称和类型，不读正文。过滤或截断才读指南
---

按用户指定的范围列目录。根目录用 sandbox_repo_topology({cwd:".",maxDepth:1})，子目录传相对路径。只提取目录树中的实际名称和类型，列清单无需读取文件正文。sandbox_status 只列缓存仓库，空仓库列表不能证明目录为空。
拓扑会过滤部分文件。按目录计划仅使用可见拓扑工具，不读文件内容，不执行命令。过滤或截断时注明范围。已有所需名称就交付。
