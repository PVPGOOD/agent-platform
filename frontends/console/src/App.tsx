import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiClient,
  type BuildInfo as Build,
  type UpdateNoticeGroup,
} from "@agent-platform/api-contracts";
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bot,
  BookOpen,
  MessageSquare,
  Moon,
  PanelLeft,
  Plug,
  Settings2,
  Sun,
  Users,
  Wrench,
} from "lucide-react";
import { Providers } from "./pages/Providers.js";
import { Agents } from "./pages/Agents.js";
import { Workbench } from "./pages/Workbench.js";
import { Runs } from "./pages/Runs.js";
import { Usage } from "./pages/Usage.js";
import { Memory } from "./pages/Memory.js";
import { Tools } from "./pages/Tools.js";
import { BuildInfo } from "./components/BuildInfo.js";
import { Button } from "./components/ui/Button.js";
import { Dialog } from "./components/ui/Dialog.js";
import { PasswordField, RadioGroup } from "./components/ui/Fields.js";
import { ActionFeedback, PageHeader, Section } from "./components/Layout.js";
import { useResource } from "./hooks/useResource.js";
import { useAction } from "./hooks/useAction.js";
import { useAppearance } from "./hooks/useAppearance.js";
import { Identities } from "./pages/Identities.js";

const pages = [
  { id: "simulator", label: "调试工作台", icon: MessageSquare },
  { id: "runs", label: "执行记录", icon: Activity },
  { id: "usage", label: "Token 统计", icon: BarChart3 },
  { id: "memory", label: "记忆", icon: BookOpen },
  { id: "providers", label: "供应商与模型", icon: Plug },
  { id: "agents", label: "Agent 配置", icon: Bot },
  { id: "tools", label: "工具与 MCP", icon: Wrench },
  { id: "settings", label: "控制台设置", icon: Settings2 },
  { id: "identities", label: "连接器用户与身份", icon: Users },
] as const;
type Page = (typeof pages)[number]["id"];
const pageId = (hash: string) =>
  hash.startsWith("tools/") || hash.startsWith("settings/") ? hash.split("/")[0] : hash;
const validPage = (value: string): Page =>
  pages.find((page) => page.id === pageId(value))?.id ?? "simulator";

export function App() {
  const [route, setRoute] = useState(() => window.location.hash.slice(1));
  const page = validPage(route);
  const [token, setToken] = useState("");
  const { theme, accent, setTheme, setAccent } = useAppearance();
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try {
      return localStorage.getItem("agent-console-sidebar-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("agent-console-sidebar-collapsed", next ? "1" : "0");
      } catch {
        /* ignore */
      }
      return next;
    });
  };
  const [agentDirty, setAgentDirty] = useState(false);
  const [discard, setDiscard] = useState<{ proceed(): void; cancel?(): void } | null>(null);
  const confirmDiscard = useCallback(
    (proceed: () => void, cancel?: () => void) => {
      if (agentDirty) setDiscard(cancel ? { proceed, cancel } : { proceed });
      else proceed();
    },
    [agentDirty],
  );
  const api = useMemo(() => new ApiClient("/api/v1", token), [token]);
  const health = useResource(
    useCallback(() => api.health(), [api]),
    3000,
  );
  useEffect(() => {
    const updatePage = () => {
      const hash = window.location.hash.slice(1);
      if (hash === route || (hash && !pages.some((item) => item.id === pageId(hash)))) return;
      confirmDiscard(
        () => setRoute(hash),
        () => window.history.replaceState(window.history.state, "", `#${route}`),
      );
    };
    window.addEventListener("hashchange", updatePage);
    return () => window.removeEventListener("hashchange", updatePage);
  }, [confirmDiscard, route]);
  useEffect(() => {
    if (!agentDirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [agentDirty]);
  useEffect(() => {
    document.title = `${pages.find((item) => item.id === page)?.label ?? "调试台"} · Agent platform`;
  }, [page]);
  const connectors = health.error ? [] : (health.data?.connectors ?? []);
  const serverBuild = health.error ? undefined : health.data?.build;
  const onlineCount = connectors.filter((connector) => connector.connected).length;
  return (
    <div className={`app-shell ${sidebarCollapsed ? "app-shell--collapsed" : ""}`}>
      <a className="skip-link" href="#main-content">
        跳转到主要内容
      </a>
      <aside className="sidebar" aria-label="工作空间导航">
        <div className="sidebar-header">
          {!sidebarCollapsed && (
            <a href="#simulator" className="brand">
              <span>Agent platform</span>
            </a>
          )}
          <Button
            variant="ghost"
            iconOnly
            className="sidebar-toggle"
            aria-label={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
            aria-expanded={!sidebarCollapsed}
            title={sidebarCollapsed ? "展开侧边栏" : "收起侧边栏"}
            onClick={toggleSidebar}
          >
            <PanelLeft size={18} strokeWidth={1.75} aria-hidden="true" />
          </Button>
        </div>
        <nav className="app-nav" aria-label="主要导航">
          {pages.map(({ id, label, icon: Icon }) => (
            <a
              key={id}
              href={`#${id}`}
              title={sidebarCollapsed ? label : undefined}
              aria-label={sidebarCollapsed ? label : undefined}
              aria-current={page === id ? "page" : undefined}
              onClick={(event) => {
                if (
                  !agentDirty ||
                  page === id ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey ||
                  event.altKey
                )
                  return;
                event.preventDefault();
                confirmDiscard(() => {
                  window.location.hash = id;
                  setRoute(id);
                });
              }}
            >
              <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
              {!sidebarCollapsed && <span>{label}</span>}
            </a>
          ))}
        </nav>
        <div className="sidebar-footer">
          <Button
            variant="ghost"
            iconOnly
            aria-label={theme === "light" ? "切换深色主题" : "切换浅色主题"}
            title={theme === "light" ? "切换深色主题" : "切换浅色主题"}
            onClick={() => setTheme(theme === "light" ? "dark" : "light")}
          >
            {theme === "light" ? (
              <Moon size={16} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Sun size={16} strokeWidth={1.75} aria-hidden="true" />
            )}
          </Button>
        </div>
        {!sidebarCollapsed && <BuildInfo server={serverBuild} />}
      </aside>
      <div className="app-body">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>工作空间</span>
            <span aria-hidden="true">/</span>
            <span>{pages.find((item) => item.id === page)?.label}</span>
          </div>
          <div className="row">
            <span
              className={`status-pill status-pill--${health.error ? "danger" : onlineCount > 0 && onlineCount === connectors.length ? "success" : "warning"}`}
              title={connectors
                .map(({ name, connected }) => `${name}：${connected ? "在线" : "离线"}`)
                .join("\n")}
            >
              <span className="status-dot" aria-hidden="true" />
              {health.loading
                ? "检查中"
                : health.error
                  ? "平台未连接"
                  : connectors.length > 1
                    ? `连接器 ${onlineCount}/${connectors.length} 在线`
                    : onlineCount > 0
                      ? "连接器在线"
                      : "连接器离线"}
            </span>
          </div>
        </header>
        <main
          id="main-content"
          className={`page-container ${page === "simulator" ? "page-container--workbench" : page === "providers" ? "page-container--providers" : ""}`}
          tabIndex={-1}
        >
          {page === "simulator" && <Workbench api={api} connectors={connectors} />}
          {page === "runs" && <Runs api={api} />}
          {page === "usage" && <Usage api={api} />}
          {page === "memory" && <Memory api={api} />}
          {page === "providers" && <Providers api={api} />}
          {page === "agents" && (
            <Agents api={api} onDirtyChange={setAgentDirty} confirmDiscard={confirmDiscard} />
          )}
          {page === "tools" && <Tools api={api} section={route.split("/")[1] ?? ""} />}
          {page === "settings" && (
            <ConsoleSettings
              api={api}
              section={route.split("/")[1]}
              serverBuild={serverBuild}
              theme={theme}
              accent={accent}
              setTheme={setTheme}
              setAccent={setAccent}
              setToken={setToken}
            />
          )}
          {page === "identities" && <Identities api={api} />}
          {page !== "simulator" && (
            <footer className="page-footer">
              <span>数据来自当前平台服务</span>
              <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer">
                API 契约
                <ArrowUpRight size={12} strokeWidth={1.75} aria-hidden="true" />
              </a>
            </footer>
          )}
        </main>
      </div>
      <Dialog
        open={discard !== null}
        title="放弃未保存的修改？"
        description="继续后，未保存的 Agent 配置将丢失。你也可以返回编辑并先保存。"
        onClose={() => {
          discard?.cancel?.();
          setDiscard(null);
        }}
      >
        <div className="form-actions">
          <Button
            data-dialog-initial-focus
            onClick={() => {
              discard?.cancel?.();
              setDiscard(null);
            }}
          >
            继续编辑
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              discard?.proceed();
              setDiscard(null);
            }}
          >
            放弃修改
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

const settingsSections = [
  { id: "appearance", label: "外观" },
  { id: "authentication", label: "API 认证" },
  { id: "updates", label: "平台更新" },
] as const;

function ConsoleSettings({
  api,
  section,
  serverBuild,
  theme,
  accent,
  setTheme,
  setAccent,
  setToken,
}: {
  api: ApiClient;
  section: string | undefined;
  serverBuild: Build | undefined;
  theme: string;
  accent: string;
  setTheme(value: string): void;
  setAccent(value: string): void;
  setToken(value: string): void;
}) {
  const [credential, setCredential] = useState("");
  const action = useAction();
  const active = settingsSections.find((item) => item.id === section) ?? settingsSections[0];
  return (
    <>
      <PageHeader title="控制台设置" description="管理当前浏览器的外观、API 认证和平台更新。" />
      <div className="console-settings-layout">
        <nav className="surface console-settings-nav model-group-nav" aria-label="控制台设置分类">
          {settingsSections.map(({ id, label }) => (
            <a
              key={id}
              href={`#settings/${id}`}
              className="ui-button ui-button--ghost ui-button--rounded"
              aria-current={id === active.id ? "page" : undefined}
            >
              {label}
            </a>
          ))}
        </nav>
        {active.id === "appearance" && (
          <Section title="外观" description="外观只影响当前浏览器。">
            <div className="surface-body compact-stack">
              <RadioGroup
                label="主题"
                name="theme"
                value={theme}
                options={[
                  { value: "light", label: "浅色" },
                  { value: "dark", label: "深色" },
                ]}
                onChange={setTheme}
              />
              <RadioGroup
                label="强调色"
                name="accent"
                value={accent}
                options={[
                  { value: "neutral", label: "中性" },
                  { value: "blue", label: "蓝色" },
                  { value: "violet", label: "紫色" },
                ]}
                onChange={setAccent}
              />
            </div>
          </Section>
        )}
        {active.id === "authentication" && (
          <Section title="API 认证" description="API token 仅保存在当前页面内存中。">
            <form
              className="surface-body compact-stack"
              onSubmit={(event) => {
                event.preventDefault();
                void action.execute(async () => {
                  await new ApiClient("/api/v1", credential).health();
                  setToken(credential);
                  setCredential("");
                }, "认证已应用，页面数据将重新加载。");
              }}
            >
              <PasswordField
                label="API token"
                value={credential}
                onChange={(event) => {
                  setCredential(event.target.value);
                  action.reset();
                }}
                autoComplete="off"
                description="仅在服务端配置了 API_TOKEN 时填写。留空可以恢复无 token 请求。"
              />
              <ActionFeedback error={action.error} success={action.success} />
              <div className="form-actions">
                <Button type="submit" variant="primary" loading={action.pending}>
                  {action.pending ? "验证认证中" : "应用认证"}
                </Button>
              </div>
            </form>
          </Section>
        )}
        {active.id === "updates" && <PlatformUpdates api={api} serverBuild={serverBuild} />}
      </div>
    </>
  );
}

const updateLabels = {
  unmanaged: "当前为非托管运行",
  ready: "等待检查",
  checking: "正在检查",
  current: "已是最新版本",
  downloading: "正在下载",
  waiting: "已下载，等待当前执行结束",
  installing: "正在更新",
  updated: "更新完成",
  retrying: "暂时无法检查或下载，将自动重试",
  rolled_back: "更新失败，已回滚",
};

function noticeGroupKey(group: UpdateNoticeGroup) {
  return `${group.connectorId}\u0000${group.platform}\u0000${group.conversationId}`;
}

function PlatformUpdates({ api, serverBuild }: { api: ApiClient; serverBuild: Build | undefined }) {
  const status = useResource(
    useCallback(() => api.updateStatus(), [api]),
    3000,
  );
  const noticeGroups = useResource(useCallback(() => api.updateNoticeGroups(), [api]));
  const conversations = useResource(useCallback(() => api.conversations(), [api]));
  const [draftGroups, setDraftGroups] = useState<UpdateNoticeGroup[] | null>(null);
  const action = useAction();
  const groupAction = useAction();
  const info = status.data;
  const disabled = info?.state === "unmanaged" || info?.state === "checking";
  const savedGroups = noticeGroups.data ?? [];
  const activeGroups = draftGroups ?? savedGroups;
  const selectedKeys = new Set(activeGroups.map(noticeGroupKey));
  const savedKeys = new Set(savedGroups.map(noticeGroupKey));
  const groupsChanged =
    selectedKeys.size !== savedKeys.size || [...selectedKeys].some((key) => !savedKeys.has(key));
  const groupCandidates = (conversations.data ?? [])
    .filter((item) => item.kind !== "private")
    .map((item) => ({
      connectorId: item.connectorId,
      platform: item.platform,
      conversationId: item.externalId,
      label: `${item.name}（${item.platform} · ${item.connectorId}）`,
    }));
  const candidateKeys = new Set(groupCandidates.map(noticeGroupKey));
  const extraConfigured = activeGroups
    .filter((item) => !candidateKeys.has(noticeGroupKey(item)))
    .map((item) => ({
      ...item,
      label: `${item.conversationId}（${item.platform} · ${item.connectorId}）`,
    }));
  const allGroupOptions = [...groupCandidates, ...extraConfigured];
  const toggleGroup = (group: UpdateNoticeGroup) => {
    const key = noticeGroupKey(group);
    const next = selectedKeys.has(key)
      ? activeGroups.filter((item) => noticeGroupKey(item) !== key)
      : [
          ...activeGroups,
          {
            connectorId: group.connectorId,
            platform: group.platform,
            conversationId: group.conversationId,
          },
        ];
    setDraftGroups(next);
    groupAction.reset();
  };
  return (
    <Section title="平台更新">
      <div className="surface-body compact-stack">
        <BuildInfo server={serverBuild} detailed />
        <div role="status">
          {info ? (
            <>
              <p>{updateLabels[info.state]}</p>
              {info.version && info.version !== serverBuild?.version && (
                <p>服务端版本：{info.version}</p>
              )}
              {info.targetVersion && <p>目标版本：{info.targetVersion}</p>}
              {info.checkedAt && <p>上次检查：{new Date(info.checkedAt).toLocaleString()}</p>}
            </>
          ) : status.loading ? (
            <p>正在读取更新状态…</p>
          ) : null}
        </div>
        <ActionFeedback error={action.error ?? status.error} success={action.success} />
        <div>
          <Button
            disabled={disabled || status.loading}
            loading={action.pending}
            onClick={() =>
              void action.execute(
                async () => {
                  if (status.error && !info) {
                    status.refresh();
                    return;
                  }
                  await api.checkForUpdate();
                  status.refresh();
                },
                info ? "已请求检查更新" : "",
              )
            }
          >
            {status.error && !info ? "重试" : "检查更新"}
          </Button>
        </div>
        <div className="compact-stack">
          <h3>更新通知群</h3>
          <p className="caption">
            选择自动更新前预告离线、更新后恢复上线时要通知的群聊（支持所有已接入连接器的群）。
          </p>
          {allGroupOptions.length === 0 ? (
            <p className="caption">暂无可选群聊。群聊收到消息后会自动出现在这里。</p>
          ) : (
            <div className="compact-stack" role="group" aria-label="更新通知群列表">
              {allGroupOptions.map((option) => {
                const key = noticeGroupKey(option);
                return (
                  <label key={key} className="ui-checkbox">
                    <input
                      type="checkbox"
                      checked={selectedKeys.has(key)}
                      disabled={groupAction.pending}
                      onChange={() => toggleGroup(option)}
                    />
                    <span>{option.label}</span>
                  </label>
                );
              })}
            </div>
          )}
          <ActionFeedback
            error={groupAction.error ?? noticeGroups.error}
            success={groupAction.success}
          />
          <div>
            <Button
              variant="primary"
              disabled={!groupsChanged || noticeGroups.loading}
              loading={groupAction.pending}
              onClick={() =>
                void groupAction.execute(async () => {
                  const saved = await api.setUpdateNoticeGroups(activeGroups);
                  setDraftGroups(saved);
                  noticeGroups.refresh();
                }, "更新通知群已保存。")
              }
            >
              保存通知群
            </Button>
          </div>
        </div>
      </div>
    </Section>
  );
}
