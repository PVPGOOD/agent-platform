# 生产安装

**数据库升级**：新安装可直接启动。已有数据库最低支持已完成 v0.9.0 初始化的版本（schema_version ≥ 7）。更早版本须先同时备份数据库和主密钥，用 v0.13.0 启动一次并确认用户、群组、记忆和用量正常，再升级。新版不再从旧身份表、历史消息或执行节点回填数据。旧部署升级前如有未迁移记忆或单密钥搜索配置，先在 v0.13.0 的记忆和工具页面完成迁移并核对配置。新版已移除遗留扫描和迁移接口。

生产发行包支持 Intel Mac。安装 x64 版 Node.js 24+，从同一 GitHub Release 下载 `agent-platform-vX.Y.Z-macos-x64.tar.gz` 及 `SHA256SUMS`，用 `shasum -a 256 -c SHA256SUMS` 校验后解压。宿主机无需 Git、pnpm 或源码。

在解压目录执行 `node deploy/install.mjs /opt/agent-platform`。安装目录须由服务账号独占写入，安装命令不覆盖已有部署。启动入口为 `runtime/launcher.mjs`。旧部署需先备份配置、数据库、主密钥和 `runtime/`，再安装新版 `runtime/` 并修改服务入口。后续启动时自动加载已提交版本中的更新器，固定入口本身需由管理员维护。

## 配置

在安装目录创建 `data/.env`，仅允许服务账号及管理员读取：

```dotenv
# 公开仓库无需 Token。仅私有仓库或需要认证时设置：
# AGENT_UPDATE_GITHUB_TOKEN=...
# 可选，仅加速公开发行包
AGENT_UPDATE_DOWNLOAD_PROXY=https://gh.qwq.lu/
# 可选，固定 Ed25519 公钥（base64 SPKI）
# AGENT_UPDATE_PUBLIC_KEY=...
# 可选：安装前预告、升级成功后报到的群。填写实际连接器 ID、平台和群号，多个群放在同一数组内。
# AGENT_UPDATE_NOTICE_GROUPS='[{"connectorId":"shirobot-qq","platform":"qq","conversationId":"123456"}]'
HOST=127.0.0.1
PORT=3100
CONNECTOR_URL=ws://127.0.0.1:3102/ws
CONNECTOR_TOKEN=...
```

Token 使用对发行仓库只有 **Contents: Read** 的 GitHub 凭据。`DATABASE_PATH` 默认为 `data/platform.sqlite`，相对自定义路径也从 `data/` 解析。迁移已有安装时，停止原平台后把 SQLite 数据库与 `master.key` 一起拷入 `data/`，按生产环境设置连接器地址、代理及 `NO_PROXY`。生产运行不启动 Mock 连接器。

下载镜像仅用于公开仓库的发行包，不接收 GitHub Token。`latest.json` 与旧版 `SHA256SUMS` 始终从 GitHub 获取；镜像不可用或校验失败时改用官方地址。删除 `AGENT_UPDATE_DOWNLOAD_PROXY` 可关闭加速。断点续传按 SHA-256 区分文件，最终校验完整制品。

签名发布可选：在发布仓库的 Actions Secret 中设置 `AGENT_RELEASE_SIGNING_KEY`（Ed25519 PKCS#8 DER 的 base64），仅把配对的公钥配置到部署端。固定公钥后必须有有效签名，旧的无签名清单不可用于安装。建议同时在 GitHub 仓库设置中启用不可变发行版。

## 开机启动

用专用普通账号运行，将 `service/com.agent-platform.service.plist` 中的 `UserName`、Node 与安装目录改成实际值。复制到 `/Library/LaunchDaemons/`，设为 `root:wheel` 和 `0644`，再执行 `sudo launchctl bootstrap system /Library/LaunchDaemons/com.agent-platform.service.plist`。FileVault 冷启动仍需先解锁磁盘。

LaunchDaemon 托管更新器，更新器托管平台子进程。日常可在「控制台设置 → 平台更新」立即触发检查。自动检查间隔是 2 分钟；限流和网络错误会退避。更新失败的版本可通过发布更高版本替换。更新期间存在一次短暂重启；旧会话和密钥不随应用版本切换。成功更新后保留最近三个应用版本。
