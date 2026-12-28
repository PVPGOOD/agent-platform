# 安全策略（Security Policy）

## 支持的版本

仅对最新正式发行版提供安全修复：

| 版本         | 是否支持                 |
| ------------ | ------------------------ |
| 最新 Release | 支持                     |
| 更早版本     | 不再维护，请升级至最新版 |

## 漏洞报告

**请勿**在公开 Issue、PR 或讨论区披露安全漏洞、可复现 PoC、密钥、Token 或真实会话数据。

请通过以下私密渠道提交：

- GitHub **Security Advisories**：进入仓库 **Security → Report a vulnerability** 创建私密报告。

报告建议包含：

1. 受影响的版本与部署方式（发行包 / 本地开发 / 宿主机或 Docker 沙箱）。
2. 漏洞类型、触发路径与最小复现步骤。
3. 潜在影响范围（越权、SSRF、密钥泄露、路径逃逸等）。

## 安全模型与核心边界

完整防御纵深与源码 enforcement 入口见 [docs/04-安全与部署.md](docs/04-安全与部署.md)。核心承诺如下：

- **鉴权与凭据**：所有 `/api/*` 默认要求鉴权（Better Auth 会话 Cookie 或常量时间比对的 `Bearer API_TOKEN`）；密钥经 `AES-256-GCM` 静态加密存储，不出现在响应、日志与请求快照中。
- **身份与工具门禁**：平台角色仅源自身份表（不由模型声明）；`ToolRegistry` 强校验角色、作用域与 `risk === "external"`（默认 fail-closed）；成员有副作用调用与不可用守卫一律 fail-closed。
- **扩展与网络隔离**：扩展插件仅能经 `host.vault` 代理携带白名单 origin 密钥；外部抓取与媒体下载经 DNS+IP SSRF 校验；Webhook 禁重定向。
- **工作区与 Git 边界**：宿主机工作区通过祖先目录 `realpath` 防符号链接逃逸；自由命令仅限 `owner`，容器模式绝不降级宿主机；`sandbox_git_pr` 拒绝直推 `main` / `master`。
- **隐私边界**：`canReadMemory()` 隔离 `private` 与 `sensitive` 记忆；Prompt 缓存键仅含哈希；对外请求头禁止携带项目名或内部标识。

## 非漏洞范围与部署责任

以下情况通常属于部署/使用边界而非平台漏洞：

- 未保护好宿主机账户权限、`master.key`、`.env` 或数据库备份（静态加密不替代操作系统权限隔离）。
- 将服务直接暴露到公网 HTTP 而未配置反向代理 HTTPS、可信 `PUBLIC_ORIGINS` 与强口令。
- `owner` / `admin` 显式授权执行的高风险命令，或安装来源不可信的自定义扩展包。
- 上游模型供应商自身的内容过滤、日志留存或可用性问题。
