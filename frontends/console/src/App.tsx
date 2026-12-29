import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiClient,
  ApiError,
  type AuthSessionView,
  type BuildInfo as Build,
} from "@agent-platform/api-contracts";
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  Bot,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  HardDrive,
  LogOut,
  MessageSquare,
  Moon,
  Plug,
  Puzzle,
  Settings2,
  ShieldCheck,
  Sun,
  Trash2,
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
import { Audit } from "./pages/Audit.js";
import { Ops } from "./pages/Ops.js";
import { Skills } from "./pages/Skills.js";
import { Regression } from "./pages/Regression.js";
import { Login } from "./pages/Login.js";
import { consoleBuild } from "./components/BuildInfo.js";
import { Button } from "./components/ui/Button.js";
import { Dialog } from "./components/ui/Dialog.js";
import { Checkbox, RadioGroup, Input, PasswordField } from "./components/ui/Fields.js";
import { ActionFeedback, PageHeader, Section } from "./components/Layout.js";
import { useResource } from "./hooks/useResource.js";
import { useAction } from "./hooks/useAction.js";
import { useAppearance } from "./hooks/useAppearance.js";
import { Identities } from "./pages/Identities.js";
import { PlatformUpdates } from "./pages/settings/PlatformUpdates.js";
import { DataManagement } from "./pages/settings/DataManagement.js";
import { NetworkProxySettings } from "./pages/settings/NetworkProxySettings.js";
import { WebhooksSettings } from "./pages/settings/Webhooks.js";

const pages = [
  { id: "simulator", label: "调试工作台", icon: MessageSquare },
  { id: "runs", label: "执行记录", icon: Activity },
  { id: "usage", label: "Token 统计", icon: BarChart3 },
  { id: "regression", label: "回归评测", icon: FlaskConical },
  { id: "memory", label: "记忆", icon: BookOpen },
  { id: "providers", label: "供应商与模型", icon: Plug },
  { id: "agents", label: "Agent 配置", icon: Bot },
  { id: "skills", label: "Skills", icon: Puzzle },
  { id: "tools", label: "MCP 与工具", icon: Wrench },
  { id: "audit", label: "安全审计", icon: ShieldCheck },
  { id: "ops", label: "运维", icon: HardDrive },
  { id: "identities", label: "用户与群管理", icon: Users },
  { id: "settings", label: "控制台设置", icon: Settings2 },
] as const;
const navGroups = [
  { label: "核心", items: pages.slice(0, 5) },
  { label: "智能体与扩展", items: pages.slice(5, 9) },
  { label: "安全与运维", items: pages.slice(9, 11) },
  { label: "系统", items: pages.slice(11, 13) },
] as const;
type Page = (typeof pages)[number]["id"];
const consoleRoute = () => window.location.hash.slice(1);
const pageId = (hash: string) =>
  hash.startsWith("tools/") || hash.startsWith("settings/") ? hash.split("/")[0] : hash;
const validPage = (value: string): Page =>
  pages.find((page) => page.id === pageId(value))?.id ?? "simulator";

function readAndClearAuthError(): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const error = params.get("auth_error");
    if (!error) return null;
    params.delete("auth_error");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    window.history.replaceState(window.history.state, "", nextUrl);
    return error;
  } catch {
    return null;
  }
}

export function App() {
  const { theme, accent, setTheme, setAccent } = useAppearance();
  const [authError, setAuthError] = useState<string | null>(() => readAndClearAuthError());
  const [session, setSession] = useState<AuthSessionView | null>(null);
  const [checkingSession, setCheckingSession] = useState(true);
  const [checkNonce, setCheckNonce] = useState(0);

  const handleUnauthorized = useCallback(() => {
    setSession((prev) =>
      prev ? { ...prev, authenticated: false, authMethod: null, user: null } : prev,
    );
    setAuthError("登录状态已过期，请重新登录。");
  }, []);

  const api = useMemo(() => new ApiClient("/api/v1", "", handleUnauthorized), [handleUnauthorized]);

  useEffect(() => {
    let active = true;
    setCheckingSession(true);
    void api
      .authSession()
      .then((next) => {
        if (!active) return;
        setSession(next);
        if (next.authenticated) setAuthError(null);
      })
      .catch(() => {
        if (!active) return;
        setSession(null);
      })
      .finally(() => {
        if (active) setCheckingSession(false);
      });
    return () => {
      active = false;
    };
  }, [api, checkNonce]);

  const handleLogout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      setSession((prev) =>
        prev ? { ...prev, authenticated: false, authMethod: null, user: null } : null,
      );
      setAuthError(null);
    }
  }, [api]);

  if (!session?.authenticated) {
    return (
      <Login
        api={api}
        session={session}
        loading={checkingSession}
        error={authError}
        onAuthenticated={(next) => {
          setSession(next);
          setAuthError(null);
        }}
        onRetry={() => {
          setAuthError(null);
          setCheckNonce((n) => n + 1);
        }}
      />
    );
  }

  return (
    <AuthenticatedConsole
      api={api}
      session={session}
      onLogout={handleLogout}
      theme={theme}
      accent={accent}
      setTheme={setTheme}
      setAccent={setAccent}
    />
  );
}

function AuthenticatedConsole({
  api,
  session,
  onLogout,
  theme,
  accent,
  setTheme,
  setAccent,
}: {
  api: ApiClient;
  session: AuthSessionView;
  onLogout(): Promise<void>;
  theme: string;
  accent: string;
  setTheme(value: string): void;
  setAccent(value: string): void;
}) {
  const [route, setRoute] = useState(consoleRoute);
  const page = validPage(route);
  const [workbenchActions, setWorkbenchActions] = useState<HTMLDivElement | null>(null);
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
            {sidebarCollapsed ? (
              <ChevronRight size={16} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <ChevronLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            )}
          </Button>
        </div>
        <nav className="app-nav" aria-label="主要导航">
          {navGroups.map((group) => (
            <div className="app-nav-group" key={group.label}>
              <div className="app-nav-label">{group.label}</div>
              {group.items.map(({ id, label, icon: Icon }) => (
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
                  <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                  {!sidebarCollapsed && <span>{label}</span>}
                </a>
              ))}
            </div>
          ))}
        </nav>
        <div className="sidebar-footer">
          <div
            className="sidebar-user"
            title={
              session.user
                ? `${session.user.name || session.user.email}\n版本 ${consoleBuild.version}${consoleBuild.commit ? ` · ${consoleBuild.commit.slice(0, 7)}` : ""}`
                : undefined
            }
          >
            <span className="sidebar-avatar" aria-hidden="true">
              {(session.user?.name || session.user?.email || "U").slice(0, 1)}
            </span>
            {!sidebarCollapsed && (
              <span className="sidebar-user-name">
                {session.user?.name || session.user?.email?.split("@")[0] || "管理员"}
              </span>
            )}
          </div>
          <div className="sidebar-footer-actions">
            <Button
              variant="ghost"
              iconOnly
              aria-label={theme === "light" ? "切换深色主题" : "切换浅色主题"}
              title={theme === "light" ? "切换深色主题" : "切换浅色主题"}
              onClick={() => setTheme(theme === "light" ? "dark" : "light")}
            >
              {theme === "light" ? (
                <Moon size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <Sun size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
            </Button>
            <Button
              variant="ghost"
              iconOnly
              aria-label="退出登录"
              title={session.user ? `退出登录 (${session.user.email})` : "退出登录"}
              onClick={() => void onLogout()}
            >
              <LogOut size={15} strokeWidth={1.75} aria-hidden="true" />
            </Button>
          </div>
        </div>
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
          className={`page-container ${
            page === "simulator"
              ? "page-container--workbench"
              : page === "regression" || page === "runs"
                ? "page-container--fluid"
                : page === "providers"
                  ? "page-container--wide"
                  : ""
          }`}
          tabIndex={-1}
        >
          {page === "simulator" && (
            <Workbench api={api} connectors={connectors} actions={workbenchActions} />
          )}
          {page === "runs" && <Runs api={api} />}
          {page === "usage" && <Usage api={api} />}
          {page === "regression" && <Regression api={api} />}
          {page === "memory" && <Memory api={api} />}
          {page === "providers" && <Providers api={api} />}
          {page === "agents" && (
            <Agents api={api} onDirtyChange={setAgentDirty} confirmDiscard={confirmDiscard} />
          )}
          {page === "skills" && <Skills api={api} />}
          {page === "tools" && <Tools api={api} section={route.split("/")[1] ?? ""} />}
          {page === "audit" && <Audit api={api} />}
          {page === "ops" && <Ops api={api} />}
          {page === "settings" && (
            <ConsoleSettings
              api={api}
              section={route.split("/")[1]}
              serverBuild={serverBuild}
              theme={theme}
              accent={accent}
              setTheme={setTheme}
              setAccent={setAccent}
              session={session}
              onLogout={onLogout}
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
  { id: "authentication", label: "登录认证" },
  { id: "network", label: "网络代理" },
  { id: "webhooks", label: "Webhook 通知" },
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
  session,
  onLogout,
}: {
  api: ApiClient;
  section: string | undefined;
  serverBuild: Build | undefined;
  theme: string;
  accent: string;
  setTheme(value: string): void;
  setAccent(value: string): void;
  session: AuthSessionView;
  onLogout(): Promise<void>;
}) {
  const action = useAction();
  const active = settingsSections.find((item) => item.id === section) ?? settingsSections[0];
  return (
    <>
      <PageHeader title="控制台设置" description="管理当前浏览器的外观、登录认证和平台更新。" />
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
          <div className="compact-stack">
            <Section title="登录认证">
              <div className="surface-body compact-stack">
                {session.user ? (
                  <div className="auth-user-card">
                    <div className="auth-user-meta">
                      <strong>{session.user.name}</strong>
                      <span>{session.user.email} · 管理员（Owner）</span>
                    </div>
                  </div>
                ) : (
                  <p className="login-hint">当前通过服务端 API Token 会话访问。</p>
                )}
                <ActionFeedback error={action.error} success={action.success} />
                <div className="form-actions">
                  <Button
                    variant="danger"
                    loading={action.pending}
                    onClick={() => void action.execute(onLogout, "已退出登录。")}
                  >
                    <LogOut size={15} strokeWidth={1.75} aria-hidden="true" />
                    退出登录
                  </Button>
                </div>
              </div>
            </Section>
            {session.authMethod === "session" && <ChangePasswordSettings api={api} />}
            <PublicOriginsSettings api={api} />
          </div>
        )}
        {active.id === "network" && <NetworkProxySettings api={api} />}
        {active.id === "webhooks" && <WebhooksSettings api={api} />}
        {active.id === "data" && <DataManagement api={api} />}
        {active.id === "updates" && <PlatformUpdates api={api} serverBuild={serverBuild} />}
      </div>
    </>
  );
}

function ChangePasswordSettings({ api }: { api: ApiClient }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(true);
  const action = useAction();

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    if (newPassword !== confirmPassword) {
      void action.execute(async () => {
        throw new ApiError(400, "PASSWORD_MISMATCH", "两次输入的新密码不一致");
      }, "");
      return;
    }
    void action.execute(
      async () => {
        await api.changePassword({
          currentPassword,
          newPassword,
          revokeOtherSessions,
        });
        setCurrentPassword("");
        setNewPassword("");
        setConfirmPassword("");
      },
      revokeOtherSessions ? "密码已修改，其他会话已失效。" : "密码已修改。",
    );
  };

  return (
    <Section title="修改密码">
      <form className="surface-body compact-stack" onSubmit={handleSubmit}>
        <PasswordField
          label="当前密码"
          value={currentPassword}
          onChange={(e) => {
            setCurrentPassword(e.target.value);
            action.reset();
          }}
          required
          autoComplete="current-password"
        />
        <PasswordField
          label="新密码"
          value={newPassword}
          onChange={(e) => {
            setNewPassword(e.target.value);
            action.reset();
          }}
          required
          minLength={8}
          maxLength={128}
          autoComplete="new-password"
          description="至少 8 位字符。"
        />
        <PasswordField
          label="确认新密码"
          value={confirmPassword}
          onChange={(e) => {
            setConfirmPassword(e.target.value);
            action.reset();
          }}
          required
          minLength={8}
          maxLength={128}
          autoComplete="new-password"
        />
        <Checkbox
          label="同时使其他设备的登录会话失效"
          checked={revokeOtherSessions}
          onChange={(e) => setRevokeOtherSessions(e.target.checked)}
        />
        <ActionFeedback error={action.error} success={action.success} />
        <div className="form-actions">
          <Button type="submit" variant="primary" loading={action.pending}>
            更新密码
          </Button>
        </div>
      </form>
    </Section>
  );
}

function PublicOriginsSettings({ api }: { api: ApiClient }) {
  const [origins, setOrigins] = useState<string[]>([]);
  const [envOrigins, setEnvOrigins] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [loaded, setLoaded] = useState(false);
  const action = useAction();

  useEffect(() => {
    let active = true;
    void api
      .authSettings()
      .then((res) => {
        if (!active) return;
        setOrigins(res.publicOrigins);
        setEnvOrigins(res.envOrigins);
        setLoaded(true);
      })
      .catch(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [api]);

  const saveList = (next: string[], message: string, clearDraft = false) => {
    void action.execute(async () => {
      const updated = await api.updateAuthSettings(next);
      setOrigins(updated.publicOrigins);
      setEnvOrigins(updated.envOrigins);
      if (clearDraft) setDraft("");
    }, message);
  };

  const handleAdd = (event: React.FormEvent) => {
    event.preventDefault();
    const raw = draft.trim();
    if (!raw) return;
    let normalized: string;
    try {
      const parsed = new URL(raw);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new Error("protocol");
      }
      normalized = parsed.origin;
    } catch {
      void action.execute(async () => {
        throw new ApiError(
          400,
          "INVALID_ORIGIN_INPUT",
          "请输入完整的 http:// 或 https:// 地址，例如 https://agent.example.com",
        );
      }, "");
      return;
    }
    if (origins.includes(normalized)) {
      setDraft("");
      return;
    }
    saveList([...origins, normalized], "已添加公网域名。", true);
  };

  const handleRemove = (target: string) => {
    saveList(
      origins.filter((item) => item !== target),
      "已移除公网域名。",
    );
  };

  return (
    <Section title="公网访问域名" description="本地地址默认放行，与 Tunnel 域名互不影响。">
      <div className="surface-body compact-stack">
        <form className="origin-add-row" onSubmit={handleAdd}>
          <Input
            label="添加域名"
            type="url"
            disabled={!loaded || action.pending}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              action.reset();
            }}
            placeholder="https://agent.example.com"
          />
          <Button
            type="submit"
            variant="primary"
            loading={action.pending}
            disabled={!loaded || !draft.trim()}
          >
            添加
          </Button>
        </form>

        <ActionFeedback error={action.error} success={action.success} />

        <div className="origin-list">
          <div className="origin-item">
            <span className="audit-mono">http://127.0.0.1 / http://localhost</span>
            <span className="audit-badge">默认</span>
          </div>
          {envOrigins.map((item) => (
            <div className="origin-item" key={`env-${item}`}>
              <span className="audit-mono">{item}</span>
              <span className="audit-badge">环境变量</span>
            </div>
          ))}
          {origins.map((item) => (
            <div className="origin-item" key={item}>
              <span className="audit-mono">{item}</span>
              <Button
                variant="ghost"
                iconOnly
                aria-label={`删除 ${item}`}
                title="删除"
                disabled={action.pending}
                onClick={() => handleRemove(item)}
              >
                <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      </div>
    </Section>
  );
}
