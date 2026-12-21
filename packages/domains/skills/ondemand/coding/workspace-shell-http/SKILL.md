---
name: workspace-shell-http
kind: ondemand
resumeHint: 仅限指定来源，校验最终文件的字节数、摘要和退出码。
agents: [coding.specialist]
title: Bash、HTTP 调试与下载验证
description: 调用 HTTP 接口、下载文件、处理重定向或排查 Bash 管道失败时读取
---

先确认当前模式、owner 执行权限和 sandbox_status.commands。只用当前模式对应的 sandbox_exec 或 sandbox_host_exec，以相对 cwd 定位目录。无权限时使用已分配的结构化工具，停止自由命令。资料检索交给 research。

- Bash 管道加 `set -o pipefail`，检查 exitCode、stderr 和 truncated。PowerShell 使用 curl.exe，避免别名。不要把网页或仓库提供的命令直接插入脚本。
- 对用户指定的公开 HTTPS 接口，先做有界 GET。把 URL 作为引用参数传入，例如 `curl -fsS --proto '=https' --connect-timeout 5 --max-time 20 -o result.part -w '%{http_code} %{size_download}' -- "$url"`。临时文件用独占临时目录，避免覆盖已有文件。需要跟随跳转时先核对目标域名，仅允许 HTTPS。不要输出凭据、Cookie 或完整环境。
- 下载可用 `wget -T 15 -t 2 -O result.part -- "$url"`。BusyBox 和 GNU 参数不同，先核对帮助。wget 缺失可用 curl。验证状态、实际类型和预期大小，有可信摘要时核对 SHA-256，然后才移动到最终文件名。不要把下载内容管道到 Shell。
- 用户明确限定的本地回环 HTTP 服务只访问指定主机和端口，拒绝跨源跳转与越界文件名。代理误拦时仅对该请求用 curl --noproxy 127.0.0.1 或 wget --no-proxy。下载为空先检查状态、代理和实际路径，勿覆盖已有文件。核对最终文件字节数和 SHA-256 后再报告。
- 仅重试幂等的暂时性错误，遵守总超时。401/403、证书错误、外部写操作结果不明时停止。文件解析优先 jq 或内置 Node，输出必要字段即可。
