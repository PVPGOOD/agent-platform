# 调试台前端

独立的 React + Vite 应用，位于同一 monorepo 中，包名为 `@agent-platform/console`。默认深色中性主题，UI 组件自主实现，视觉值集中在 `src/styles/tokens.css`。

## 工作台

- 连接器会话连续对话，输入通过 mock 连接器入站，不直接调用 Agent。
- 点击一次 LLM 回答，在桌面右侧面板或窄屏抽屉中查看对应请求、工具、派发和耗时。
- 请求树来自 `/runs/:id/execution`，不生成假节点。Mock 模型和估算 token 明确标注。
- 原生 `<dialog>` 提供模态焦点管理；Radix Select 仅作为无样式可访问性基础，自主定义视觉和组件契约。
- 外观设置只写本地偏好，API token 只保存在页面内存中。

## 开发

先在仓库根目录运行 `corepack pnpm install`，再在本目录运行：

```powershell
corepack pnpm dev
```

访问 <http://127.0.0.1:5173>。`/api` 由 Vite 代理到平台服务（默认 3100）；后端尚未启动时会显示服务不可用。完整联调请在仓库根目录运行 `corepack pnpm dev`。

## 独立构建

在仓库根目录运行：

```powershell
corepack pnpm build:console
```

仅构建本应用及共享 API 契约。产物在本目录 `dist/`，可以由独立静态服务器部署，也可由平台服务托管。独立部署时须配置 `/api` 同源反向代理；当前服务的 Origin 与认证规则面向本地开发，不等同于已具备跨域生产部署配置。

## 边界

- API 调用、请求和响应类型来自 `@agent-platform/api-contracts`，源码在 `../../contracts/api`。
- 不导入 `backends` 或平台的 core、store、models、tools 包。
- 业务页面在 `src/pages`；自主 UI 组件在 `src/components/ui`，语义 token 和布局在 `src/styles`，请求/操作状态在 `src/hooks`。需要多个前端复用时再提取共享 UI 包。
- 新前端放在 `frontends` 下作为同级项目，不放入调试台目录。
