import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiClient, type BuildInfo as Build } from "@agent-platform/api-contracts";
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bot,
  BookOpen,
  Library,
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
import { Knowledge } from "./pages/Knowledge.js";
import { Tools } from "./pages/Tools.js";
import { BuildInfo, consoleBuild } from "./components/BuildInfo.js";
import { Button } from "./components/ui/Button.js";
import { Dialog } from "./components/ui/Dialog.js";
import { PasswordField, RadioGroup } from "./components/ui/Fields.js";
import { ActionFeedback, PageHeader, Section } from "./components/Layout.js";
import { useResource } from "./hooks/useResource.js";
import { useAction } from "./hooks/useAction.js";
import { useAppearance } from "./hooks/useAppearance.js";
import { Identities } from "./pages/Identities.js";
import { PlatformUpdates } from "./pages/settings/PlatformUpdates.js";
import { DataManagement } from "./pages/settings/DataManagement.js";

const pages = [
  { id: "simulator", label: "调试工作台", icon: MessageSquare },
  { id: "runs", label: "执行记录", icon: Activity },
  { id: "usage", label: "Token 统计", icon: BarChart3 },
  { id: "memory", label: "记忆", icon: BookOpen },
  { id: "knowledge", label: "资讯库", icon: Library },
  { id: "providers", label: "供应商与模型", icon: Plug },
  { id: "agents", label: "Agent 配置", icon: Bot },
  { id: "tools", label: "工具与 MCP", icon: Wrench },
  { id: "settings", label: "控制台设置", icon: Settings2 },
  { id: "identities", label: "用户与群管理", icon: Users },
] as const;
type Page = (typeof pages)[number]["id"];
const knowledgeSourcesRoute = "knowledge/sources";
const consoleRoute = () => {
  const hash = window.location.hash.slice(1);
  return hash === "tools/info-feeds" ? knowledgeSourcesRoute : hash;
};
const pageId = (hash: string) =>
  hash === knowledgeSourcesRoute
    ? "knowledge"
    : hash.startsWith("tools/") || hash.startsWith("settings/")
      ? hash.split("/")[0]
      : hash;
const validPage = (value: string): Page =>
  pages.find((page) => page.id === pageId(value))?.id ?? "simulator";

export function App() {
  const [route, setRoute] = useState(consoleRoute);
  const page = validPage(route);
  const [workbenchActions, setWorkbenchActions] = useState<HTMLDivElement | null>(null);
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
      const hash = consoleRoute();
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
    if (route === knowledgeSourcesRoute && window.location.hash === "#tools/info-feeds")
      window.history.replaceState(window.history.state, "", `#${knowledgeSourcesRoute}`);
  }, [route]);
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
  const loadedServerBuild = useRef<string | null>(null);
  useEffect(() => {
    if (!serverBuild || serverBuild.development || consoleBuild.development) return;
    const build = JSON.stringify([serverBuild.version, serverBuild.commit, serverBuild.timestamp]);
    const initialMismatch =
      loadedServerBuild.current === null &&
      (serverBuild.version !== consoleBuild.version || serverBuild.commit !== consoleBuild.commit);
    if (loadedServerBuild.current === null && !initialMismatch) loadedServerBuild.current = build;
    if (agentDirty || loadedServerBuild.current === build) return;
    const key = "agent-console-reloaded-build";
    if (initialMismatch) {
      try {
        if (sessionStorage.getItem(key) === build) {
          loadedServerBuild.current = build;
          return;
        }
      } catch {
        return; // Without a session marker, do not loop on an initially mismatched proxy.
      }
    }
    let active = true;
    void api
      .updateStatus()
      .then((status) => {
        if (!active || status.state === "installing") return;
        loadedServerBuild.current = build;
        try {
          sessionStorage.setItem(key, build);
        } catch {
          // A running tab can still reload once when its observed build changes.
        }
        window.location.reload();
      })
      .catch(() => {
        // The health poll will try again if the server is still switching builds.
      });
    return () => {
      active = false;
    };
  }, [agentDirty, api, serverBuild]);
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
          <div className="topbar-context">
            <div className="breadcrumbs">
              <span>工作空间</span>
              <span aria-hidden="true">/</span>
              <span>{pages.find((item) => item.id === page)?.label}</span>
            </div>
            {page === "simulator" && <div ref={setWorkbenchActions} />}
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
          className={`page-container ${page === "simulator" ? "page-container--workbench" : page === "providers" || page === "knowledge" ? "page-container--wide" : ""}`}
          tabIndex={-1}
        >
          {page === "simulator" && (
            <Workbench api={api} connectors={connectors} actions={workbenchActions} />
          )}
          {page === "runs" && <Runs api={api} />}
          {page === "usage" && <Usage api={api} />}
          {page === "memory" && <Memory api={api} />}
          {page === "knowledge" && (
            <Knowledge
              api={api}
              sourcesOpen={route === knowledgeSourcesRoute}
              setSourcesOpen={(open) => {
                window.location.hash = open ? knowledgeSourcesRoute : "knowledge";
              }}
            />
          )}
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
  { id: "data", label: "数据与备份" },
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
        {active.id === "data" && <DataManagement api={api} />}
        {active.id === "updates" && <PlatformUpdates api={api} serverBuild={serverBuild} />}
      </div>
    </>
  );
}
