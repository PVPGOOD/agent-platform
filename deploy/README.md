# 生产安装

生产发行包支持 Intel Mac。安装 x64 版 Node.js 24+，从同一 GitHub Release 下载 `agent-platform-vX.Y.Z-macos-x64.tar.gz` 及 `SHA256SUMS`，用 `shasum -a 256 -c SHA256SUMS` 校验后解压。宿主机无需 Git、pnpm 或源码。

在解压目录执行 `node deploy/install.mjs /opt/agent-platform`。安装目录须由服务账号独占写入，安装命令不覆盖已有部署。`runtime/` 是独立于应用版本的服务启动器；其变更需要管理员更新该目录并重启服务。

## 配置

在安装目录创建 `data/.env`，仅允许服务账号及管理员读取：

```dotenv
AGENT_UPDATE_GITHUB_TOKEN=...
# 可选：在本机填写公开发行包的 HTTPS 下载镜像
# AGENT_UPDATE_DOWNLOAD_PROXY=
HOST=127.0.0.1
PORT=3100
CONNECTOR_URL=ws://127.0.0.1:3102/ws
CONNECTOR_TOKEN=...
```

Token 使用对发行仓库只有 **Contents: Read** 的 GitHub 凭据。`DATABASE_PATH` 默认为 `data/platform.sqlite`，相对自定义路径也从 `data/` 解析。迁移已有安装时，停止原平台后把 SQLite 数据库与 `master.key` 一起拷入 `data/`，按生产环境设置连接器地址、代理及 `NO_PROXY`。生产运行不启动 Mock 连接器。

下载镜像仅用于公开仓库的发行包，不接收 GitHub Token。版本信息和 `SHA256SUMS` 始终从 GitHub 获取；镜像不可用或校验失败时改用官方地址。

## 开机启动

用专用普通账号运行，将 `service/com.agent-platform.service.plist` 中的 `UserName`、Node 与安装目录改成实际值。复制到 `/Library/LaunchDaemons/`，设为 `root:wheel` 和 `0644`，再执行 `sudo launchctl bootstrap system /Library/LaunchDaemons/com.agent-platform.service.plist`。FileVault 冷启动仍需先解锁磁盘。

LaunchDaemon 托管更新器，更新器托管平台子进程。日常可在「控制台设置 → 平台更新」立即触发检查。自动检查间隔是 30 秒；限流和网络错误会退避。更新失败的版本可通过发布更高版本替换。更新期间存在一次短暂重启；旧会话和密钥不随应用版本切换。
