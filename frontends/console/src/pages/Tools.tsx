import { SandboxWorkspace } from "./SandboxWorkspace.js";
import { useCallback, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  Globe,
  List,
  Plug,
  RotateCcw,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import {
  maxSearchKeys,
  searchProviders,
  type ApiClient,
  type BuiltinMcpIcon,
  type BuiltinMcpView,
  type McpCatalog,
  type SearchMcpView,
  type SearchMcpCheck,
} from "@agent-platform/api-contracts";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { ExtensionUpdateBar } from "../components/ExtensionUpdateBar.js";
import { McpUiViewHost } from "../components/mcp-ui/McpUiViewHost.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Badge, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Checkbox, Input, PasswordField } from "../components/ui/Fields.js";
import { RevealSecretControl } from "../components/RevealSecretControl.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";

const statusText = {
  unchecked: "未检查",
  ok: "可用",
  auth: "认证失败",
  limited: "配额不足或限流",
  unavailable: "不可用",
} as const;

const searchProviderNames = { exa: "Exa", tavily: "Tavily" } as const;

type SearchProvider = (typeof searchProviders)[number];
type KeyDraft = { rowId: string; id?: string; key: string };

const builtinIcons: Record<BuiltinMcpIcon, typeof Wrench> = {
  "git-branch": GitBranch,
  terminal: Terminal,
  search: Search,
  globe: Globe,
  wrench: Wrench,
};

export function Tools({ api, section }: { api: ApiClient; section: string }) {
  const resource = useResource(
    useCallback(async () => {
      const [search, builtins, catalog, tools] = await Promise.all([
        api.searchMcp(),
        api.builtinMcps(),
        api.mcpCatalog(),
        api.tools(),
      ]);
      return { search, builtins, catalog, tools };
    }, [api]),
  );
  const [resetOpen, setResetOpen] = useState(false);
  const resetAction = useAction();
  const data = resource.data;
  const builtins = data?.builtins ?? [];
  const navItems: Array<{
    id: string;
    label: string;
    icon: typeof Wrench;
    enabled?: boolean | undefined;
  }> = [
    { id: "search", label: "联网搜索", icon: Search, enabled: data?.search.enabled },
    ...builtins.map((item) => ({
      id: item.id,
      label: item.navLabel,
      icon: builtinIcons[item.icon] ?? Wrench,
      enabled: item.enabled,
    })),
    { id: "catalog", label: "工具列表", icon: List },
    { id: "external", label: "外部 MCP", icon: Plug },
  ];
  const active = navItems.find(({ id }) => id === section)?.id ?? navItems[0]!.id;
  const confirmResetAll = async () => {
    const result = await resetAction.execute(
      () => api.resetDefaultConfiguration("all"),
      "已恢复所有默认配置（保留供应商、模型、主 Agent 绑定、MCP 启用开关与加密凭据）。",
    );
    if (result.ok) {
      setResetOpen(false);
      resource.refresh();
    }
  };
  return (
    <>
      <PageHeader
        title="MCP 与工具"
        description="查看已注册的工具，配置内置与外部 MCP 服务，并独立更新 MCP 扩展目录。"
        action={
          <Button
            variant="ghost"
            disabled={resetAction.pending}
            onClick={() => {
              resetAction.reset();
              setResetOpen(true);
            }}
          >
            <RotateCcw size={16} strokeWidth={1.75} aria-hidden="true" />
            恢复默认配置
          </Button>
        }
      />
      <div style={{ marginBottom: "var(--space-4)" }}>
        <ExtensionUpdateBar
          api={api}
          pack="mcp"
          title="MCP 扩展目录包（mcp-v*）"
          onApplied={resource.refresh}
        />
      </div>
      {(resetAction.error || resetAction.success) && (
        <div style={{ marginBottom: "var(--space-4)" }}>
          <ActionFeedback error={resetAction.error} success={resetAction.success} />
        </div>
      )}
      <div className="tools-layout">
        <nav className="surface tools-nav" aria-label="工具与 MCP 子导航">
          <div className="model-group-nav">
            {navItems.map(({ id, label, icon: Icon, enabled }) => (
              <a
                key={id}
                href={`#tools/${id}`}
                className="ui-button ui-button--ghost ui-button--rounded"
                aria-current={active === id ? "page" : undefined}
              >
                <span className="tools-nav-item">
                  <span className="model-group-brand">
                    <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                    {label}
                  </span>
                  {enabled !== undefined && (
                    <span
                      className="tools-nav-dot"
                      data-enabled={enabled ? "true" : "false"}
                      aria-label={enabled ? "已启用" : "已关闭"}
                    />
                  )}
                </span>
              </a>
            ))}
          </div>
        </nav>
        <div className="tools-content compact-stack" aria-busy={resource.loading}>
          {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
          {!data && resource.loading && (
            <div className="surface surface-body">
              <Skeleton rows={5} />
            </div>
          )}
          {data && (
            <>
              <div hidden={active !== "search"}>
                <SearchSettings
                  key={data.search.revision}
                  view={data.search}
                  api={api}
                  refresh={resource.refresh}
                />
              </div>
              {builtins.map((builtin) => (
                <div key={builtin.id} hidden={active !== builtin.id}>
                  <BuiltinMcpPanel
                    key={`${builtin.id}:${builtin.revision}`}
                    view={builtin}
                    api={api}
                    refresh={resource.refresh}
                  />
                </div>
              ))}
              <div hidden={active !== "catalog"}>
                <Section title="主 Agent 工具列表" description="实际调用仍受角色权限和守卫检查。">
                  <div className="surface-body">
                    {!data.tools.length ? (
                      <p className="caption">当前没有已注册的工具。</p>
                    ) : (
                      <ul className="tool-card-grid">
                        {data.tools.map((tool) => (
                          <li className="tool-chip-card word-wrap" key={tool.name}>
                            <code>{tool.name}</code>
                            <p className="caption tool-chip-desc" title={tool.description}>
                              {tool.description}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </Section>
              </div>
              <div hidden={active !== "external"}>
                <Section
                  title="外部 MCP"
                  description="地址由服务端配置。在此审核工具；到 Agent 配置页选择要使用的工具。"
                >
                  <div className="surface-body stack">
                    {!data.catalog.servers.length && (
                      <p>暂无外部 MCP 服务。请先在服务端配置端点。</p>
                    )}
                    {data.catalog.servers.map((server) => (
                      <RemoteServer
                        key={`${server.id}:${server.revision}`}
                        server={server}
                        api={api}
                        refresh={resource.refresh}
                      />
                    ))}
                  </div>
                </Section>
              </div>
            </>
          )}
        </div>
      </div>
      <Dialog
        open={resetOpen}
        onClose={() => setResetOpen(false)}
        busy={resetAction.pending}
        title="恢复所有默认配置"
        description="将主 Agent、Subagent 与 MCP 参数重置为当前版本内置默认值，后续升级也会自动同步新默认配置。"
      >
        <div className="compact-stack">
          <p className="caption">
            会重置：主 Agent 人设/分段/预算与采样参数、Subagent 与工具守卫/记忆整理员绑定覆盖、全部
            Agent 的 MCP 工具分配，以及内置 MCP 的工具集与非密钥参数。
          </p>
          <p className="caption">
            会保留：供应商连接与模型列表、主 Agent 当前模型顺序、API Key / GitHub Token 凭据、内置
            MCP 启用开关，以及所有会话记录与记忆。
          </p>
          <ActionFeedback error={resetAction.error} success={null} />
          <div className="row wrap" style={{ justifyContent: "flex-end" }}>
            <Button
              disabled={resetAction.pending}
              onClick={() => setResetOpen(false)}
              data-dialog-initial-focus
            >
              取消
            </Button>
            <Button
              variant="primary"
              disabled={resetAction.pending}
              loading={resetAction.pending}
              onClick={() => void confirmResetAll()}
            >
              确认恢复默认
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

function SearchSettings({
  view,
  api,
  refresh,
}: {
  view: SearchMcpView;
  api: ApiClient;
  refresh(): void;
}) {
  const [enabled, setEnabled] = useState(view.enabled);
  const [draft, setDraft] = useState<Record<SearchProvider, KeyDraft[]>>(() => {
    const rows = (provider: SearchProvider) =>
      view.providers[provider].credentials.map(({ id }) => ({
        rowId: id,
        id,
        key: "",
      }));
    return { exa: rows("exa"), tavily: rows("tavily") };
  });
  const [healthSummary, setHealthSummary] = useState<string | null>(null);
  const action = useAction();
  const changed = (provider: SearchProvider) =>
    draft[provider].length !== view.providers[provider].credentials.length ||
    draft[provider].some(
      (row, index) =>
        row.id !== view.providers[provider].credentials[index]?.id || Boolean(row.key.trim()),
    );
  const dirty = enabled !== view.enabled || searchProviders.some(changed);
  const incomplete = searchProviders.some((provider) =>
    draft[provider].some((row) => !row.id && !row.key.trim()),
  );
  async function check(input: SearchMcpCheck) {
    setHealthSummary(null);
    const result = await action.execute(() => api.checkSearchMcp(input), "");
    if (!result.ok) return;
    const statuses = searchProviders
      .filter((provider) => !input.provider || input.provider === provider)
      .flatMap((provider) =>
        result.value.providers[provider].credentials.flatMap((entry, index) =>
          !input.credentialId || entry.id === input.credentialId
            ? [
                `${searchProviderNames[provider]} ${index + 1}：${entry.status === "ok" ? "正常" : statusText[entry.status]}`,
              ]
            : [],
        ),
      );
    setHealthSummary(
      statuses.length ? `健康检查结果：${statuses.join("；")}` : "没有已保存的密钥可检查。",
    );
    refresh();
  }
  return (
    <Section
      title="混合联网搜索"
      description="Exa 与 Tavily 并行检索；密钥仅加密保存于服务端。"
      action={
        <Badge tone={view.enabled ? "success" : "neutral"}>
          {view.enabled ? "已启用" : "已关闭"}
        </Badge>
      }
    >
      <form
        className="surface-body compact-stack"
        onSubmit={async (event) => {
          event.preventDefault();
          setHealthSummary(null);
          const result = await action.execute(
            () =>
              api.saveSearchMcp({
                revision: view.revision,
                enabled,
                credentials: Object.fromEntries(
                  searchProviders.filter(changed).map((provider) => [
                    provider,
                    draft[provider].map((row) => ({
                      ...(row.id ? { id: row.id } : {}),
                      ...(row.key.trim() ? { key: row.key.trim() } : {}),
                    })),
                  ]),
                ),
              }),
            "搜索配置已保存",
          );
          if (result.ok) refresh();
        }}
      >
        <fieldset disabled={action.pending} className="compact-stack">
          <div className="mcp-status-bar">
            <Checkbox
              label="启用 web_search"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <div className="row wrap">
              <Button
                variant="ghost"
                disabled={!searchProviders.some((id) => view.providers[id].credentials.length)}
                onClick={() => check({})}
              >
                检查全部密钥
              </Button>
              <Button type="submit" variant="primary" disabled={!dirty || incomplete}>
                保存配置
              </Button>
            </div>
          </div>
          <div className="search-provider-grid">
            {searchProviders.map((id) => {
              const label = searchProviderNames[id];
              const saved = view.providers[id].credentials;
              const update = (rows: KeyDraft[]) =>
                setDraft((current) => ({ ...current, [id]: rows }));
              return (
                <section className="search-provider compact-stack" key={id} aria-label={label}>
                  <div className="row wrap spread">
                    <h3>{label}</h3>
                    <div className="row">
                      <Badge>{saved.length ? `${saved.length} 条` : "未配置"}</Badge>
                      <Button
                        variant="ghost"
                        disabled={draft[id].length >= maxSearchKeys}
                        onClick={() =>
                          update([...draft[id], { rowId: crypto.randomUUID(), key: "" }])
                        }
                      >
                        添加密钥
                      </Button>
                    </div>
                  </div>
                  {!draft[id].length && (
                    <p className="caption">暂无密钥（最多 {maxSearchKeys} 条）。</p>
                  )}
                  {draft[id].map((row, index) => {
                    const credential = saved.find((entry) => entry.id === row.id);
                    const name = `${label} API Key ${index + 1}`;
                    return (
                      <div className="search-key compact-stack" key={row.rowId}>
                        <PasswordField
                          label={name}
                          autoComplete="off"
                          maxLength={512}
                          placeholder={credential ? "已保存（留空保持不变）" : "输入密钥"}
                          value={row.key}
                          onChange={(event) =>
                            update(
                              draft[id].map((entry) =>
                                entry.rowId === row.rowId
                                  ? { ...entry, key: event.target.value }
                                  : entry,
                              ),
                            )
                          }
                        />
                        {credential && (
                          <RevealSecretControl
                            load={() => api.revealSearchKey(id, credential.id)}
                          />
                        )}
                        <div className="row wrap spread">
                          {credential ? (
                            <Badge
                              tone={
                                credential.status === "ok"
                                  ? "success"
                                  : credential.status === "unchecked"
                                    ? "neutral"
                                    : "warning"
                              }
                            >
                              {statusText[credential.status]}
                            </Badge>
                          ) : (
                            <span className="caption">未保存</span>
                          )}
                          <div className="row">
                            {credential && (
                              <Button
                                variant="ghost"
                                aria-label={`检查 ${name}`}
                                onClick={() => check({ provider: id, credentialId: credential.id })}
                              >
                                检查
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              aria-label={`移除 ${name}`}
                              onClick={() =>
                                update(draft[id].filter((entry) => entry.rowId !== row.rowId))
                              }
                            >
                              移除
                            </Button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </section>
              );
            })}
          </div>
        </fieldset>
        <ActionFeedback error={action.error} success={action.success} />
        {healthSummary && (
          <p className="caption" role="status">
            {healthSummary}
          </p>
        )}
      </form>
    </Section>
  );
}

function RemoteServer({
  server,
  api,
  refresh,
}: {
  server: McpCatalog["servers"][number];
  api: ApiClient;
  refresh(): void;
}) {
  const action = useAction();
  async function run(task: () => Promise<McpCatalog>, message: string) {
    await action.execute(task, message);
    refresh();
  }
  return (
    <div className="compact-stack word-wrap">
      <div className="row">
        <strong>{server.id}</strong>
        <Badge>{server.enabled ? "已启用" : "已关闭"}</Badge>
        <Badge>{statusText[server.status]}</Badge>
      </div>
      <div className="row">
        <Button
          disabled={action.pending}
          onClick={() =>
            run(() => api.setMcpEnabled(server.id, server.revision, !server.enabled), "开关已保存")
          }
        >
          {server.enabled ? "停用服务" : "启用服务"}
        </Button>
        <Button
          disabled={action.pending}
          onClick={() => run(() => api.refreshMcp(server.id), "工具发现已完成")}
        >
          刷新工具与健康
        </Button>
      </div>
      <ActionFeedback error={action.error} success={action.success} />
      {!server.tools.length && <p className="caption">尚未发现工具。</p>}
      {server.tools.map((tool) => (
        <RemoteTool
          key={tool.id}
          tool={tool}
          disabled={action.pending}
          save={(approval) =>
            run(
              () => api.reviewMcp(tool.id, { revision: server.revision, approval }),
              "工具审核已保存",
            )
          }
        />
      ))}
    </div>
  );
}

function RemoteTool({
  tool,
  disabled,
  save,
}: {
  tool: McpCatalog["servers"][number]["tools"][number];
  disabled: boolean;
  save(approval: McpCatalog["servers"][number]["tools"][number]["approval"]): Promise<void>;
}) {
  const [reviewed, setReviewed] = useState(Boolean(tool.approval));
  const fixed = tool.fixedArguments ?? {};
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter(
        (item): item is string => typeof item === "string" && !Object.hasOwn(fixed, item),
      )
    : [];
  const fields =
    tool.inputSchema.properties && typeof tool.inputSchema.properties === "object"
      ? Object.keys(tool.inputSchema.properties).filter((field) => !Object.hasOwn(fixed, field))
      : [];
  const [allowed, setAllowed] = useState(tool.approval?.allowedArguments ?? required);
  return (
    <details>
      <summary>
        {tool.remoteName} · {tool.approval ? "已授权" : tool.supported ? "未授权" : "不支持"}
      </summary>
      <div className="compact-stack">
        <p className="caption">{tool.description || "无描述"}</p>
        {tool.supported && (
          <>
            <fieldset className="compact-stack" disabled={disabled}>
              <legend>允许发送到该服务的参数</legend>
              {Object.entries(fixed).map(([name, value]) => (
                <p key={name} className="caption">
                  服务端固定参数：{name} = {String(value)}
                </p>
              ))}
              {fields.map((field) => (
                <Checkbox
                  key={field}
                  label={`${field}${required.includes(field) ? "（必填）" : ""}`}
                  checked={allowed.includes(field)}
                  disabled={required.includes(field)}
                  onChange={(event) =>
                    setAllowed(
                      event.target.checked
                        ? [...allowed, field]
                        : allowed.filter((value) => value !== field),
                    )
                  }
                />
              ))}
              <Checkbox
                label="我已审核此工具为只读，并允许发送所选参数"
                checked={reviewed}
                onChange={(event) => setReviewed(event.target.checked)}
              />
            </fieldset>
            <div className="row">
              <Button
                disabled={disabled || !reviewed}
                onClick={() => save({ readOnly: true, allowedArguments: allowed })}
              >
                保存审核
              </Button>
              {tool.approval && (
                <Button disabled={disabled} onClick={() => save(null)}>
                  撤销授权
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </details>
  );
}

export function BuiltinMcpPanel({
  view,
  api,
  refresh,
}: {
  view: BuiltinMcpView;
  api: ApiClient;
  refresh(): void;
}) {
  const [enabled, setEnabled] = useState(view.enabled);
  const [toolsets, setToolsets] = useState<string[]>(() =>
    view.toolsets.filter((item) => item.enabled).map((item) => item.id),
  );
  const [values, setValues] = useState<Record<string, string | boolean | number>>(() =>
    Object.fromEntries(
      view.fields.flatMap((field) => (field.kind === "secret" ? [] : [[field.key, field.value]])),
    ),
  );
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [clearedSecrets, setClearedSecrets] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [workspace, setWorkspace] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const action = useAction();

  const initialToolsets = view.toolsets.filter((item) => item.enabled).map((item) => item.id);
  const toolsetsChanged =
    toolsets.length !== initialToolsets.length ||
    toolsets.some((id) => !initialToolsets.includes(id));
  const valuesChanged = view.fields.some(
    (field) => field.kind !== "secret" && values[field.key] !== field.value,
  );
  const secretsChanged = view.fields.some(
    (field) =>
      field.kind === "secret" &&
      (Boolean(secrets[field.key]?.trim()) || Boolean(clearedSecrets[field.key])),
  );
  const dirty = enabled !== view.enabled || toolsetsChanged || valuesChanged || secretsChanged;

  const toggleToolset = (id: string, checked: boolean) => {
    setToolsets((current) =>
      checked
        ? view.toolsets.map((g) => g.id).filter((g) => g === id || current.includes(g))
        : current.filter((item) => item !== id),
    );
  };

  const save = async () => {
    const secretPayload: Record<string, string | null> = {};
    for (const field of view.fields) {
      if (field.kind !== "secret") continue;
      if (clearedSecrets[field.key]) secretPayload[field.key] = null;
      else if (secrets[field.key]?.trim()) secretPayload[field.key] = secrets[field.key]!.trim();
    }
    const result = await action.execute(
      () =>
        api.saveBuiltinMcp(view.id, {
          revision: view.revision,
          enabled,
          ...(view.toolsets.length ? { toolsets } : {}),
          ...(valuesChanged ? { values } : {}),
          ...(Object.keys(secretPayload).length ? { secrets: secretPayload } : {}),
        }),
      `${view.navLabel} 配置已保存`,
    );
    if (result.ok) {
      setSecrets({});
      setClearedSecrets({});
      refresh();
    }
  };

  const check = async () => {
    const result = await action.execute(
      () => api.checkBuiltinMcp(view.id),
      `已完成 ${view.navLabel} 状态检查`,
    );
    if (result.ok) refresh();
  };

  const enabledToolCount = view.toolsets.length
    ? view.tools.filter((tool) => !tool.toolset || toolsets.includes(tool.toolset)).length
    : view.tools.length;
  const groupedToolsetIds = view.toolsets
    .filter((group) => view.tools.some((tool) => tool.toolset === group.id))
    .map((group) => group.id);
  const ungroupedTools = view.tools.filter((tool) => !tool.toolset);
  const allGroupsExpanded =
    groupedToolsetIds.length > 0 && groupedToolsetIds.every((id) => Boolean(expandedGroups[id]));
  const toggleGroupExpand = (id: string) =>
    setExpandedGroups((current) => ({ ...current, [id]: !current[id] }));
  const setAllGroupsExpanded = (open: boolean) =>
    setExpandedGroups(Object.fromEntries(groupedToolsetIds.map((id) => [id, open])));

  const visibleFields =
    view.id === "sandbox" && !values.useDocker
      ? view.fields.filter((field) => !["image", "cpus", "memoryMb"].includes(field.key))
      : view.fields;

  const resetLocalDraft = () => {
    setEnabled(view.enabled);
    setToolsets(initialToolsets);
    setValues(
      Object.fromEntries(
        view.fields.flatMap((field) => (field.kind === "secret" ? [] : [[field.key, field.value]])),
      ),
    );
    setSecrets({});
    setClearedSecrets({});
    action.reset();
  };

  return (
    <>
      <Section
        title={view.title}
        description={view.description}
        action={
          <div className="row">
            {view.id === "sandbox" && (
              <Button
                disabled={dirty || !view.enabled}
                title={dirty || !view.enabled ? "请先启用并保存配置" : "浏览文件与执行命令"}
                onClick={() => setWorkspace(true)}
              >
                <Terminal size={16} />
                打开工作区
              </Button>
            )}
            {dirty && (
              <Button variant="ghost" disabled={action.pending} onClick={resetLocalDraft}>
                撤销
              </Button>
            )}
            <Button
              variant="primary"
              disabled={!dirty || action.pending}
              loading={action.pending}
              onClick={() => void save()}
            >
              保存配置
            </Button>
          </div>
        }
      >
        <div className="surface-body compact-stack">
          {workspace && view.id === "sandbox" && (
            <SandboxWorkspace
              key={view.revision}
              api={api}
              revision={view.revision}
              mode={values.useDocker ? "docker" : "host"}
              close={() => setWorkspace(false)}
            />
          )}
          <div className="mcp-status-bar">
            <div className="mcp-status-meta">
              <Checkbox
                label={`启用 ${view.navLabel}`}
                checked={enabled}
                disabled={action.pending}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              {view.supportsCheck && (
                <Badge
                  tone={
                    view.status === "ok"
                      ? "success"
                      : view.status === "auth" || view.status === "limited"
                        ? "warning"
                        : "neutral"
                  }
                >
                  {statusText[view.status]}
                </Badge>
              )}
              {view.statusSummary && <span className="caption">{view.statusSummary}</span>}
            </div>
            {view.supportsCheck && (
              <Button variant="ghost" disabled={action.pending} onClick={() => void check()}>
                检查状态
              </Button>
            )}
          </div>

          {visibleFields.length > 0 && (
            <div className="mcp-field-grid">
              {visibleFields.map((field) => {
                if (field.kind === "secret") {
                  const cleared = Boolean(clearedSecrets[field.key]);
                  return (
                    <div className="compact-stack mcp-field-wide" key={field.key}>
                      <PasswordField
                        label={field.label}
                        description={field.description}
                        placeholder={field.placeholder}
                        value={secrets[field.key] ?? ""}
                        disabled={action.pending || cleared}
                        onChange={(event) =>
                          setSecrets((current) => ({ ...current, [field.key]: event.target.value }))
                        }
                      />
                      {field.hasValue && (
                        <>
                          <RevealSecretControl
                            load={() => api.revealBuiltinSecret(view.id, field.key)}
                          />
                          <Checkbox
                            label={field.clearLabel ?? `清除已保存的 ${field.label}`}
                            checked={cleared}
                            disabled={action.pending}
                            onChange={(event) => {
                              const next = event.target.checked;
                              setClearedSecrets((current) => ({ ...current, [field.key]: next }));
                              if (next) setSecrets((current) => ({ ...current, [field.key]: "" }));
                            }}
                          />
                        </>
                      )}
                    </div>
                  );
                }
                if (field.kind === "boolean") {
                  return (
                    <div className="mcp-field-wide" key={field.key}>
                      <Checkbox
                        label={field.label}
                        checked={Boolean(values[field.key])}
                        disabled={action.pending}
                        onChange={(event) =>
                          setValues((current) => ({
                            ...current,
                            [field.key]: event.target.checked,
                          }))
                        }
                      />
                    </div>
                  );
                }
                if (field.kind === "number") {
                  return (
                    <Input
                      key={field.key}
                      type="number"
                      label={field.label}
                      description={field.description}
                      min={field.min}
                      max={field.max}
                      value={String(values[field.key] ?? field.value)}
                      disabled={action.pending}
                      onChange={(event) =>
                        setValues((current) => ({
                          ...current,
                          [field.key]: Number(event.target.value),
                        }))
                      }
                    />
                  );
                }
                return (
                  <Input
                    key={field.key}
                    label={field.label}
                    description={field.description}
                    placeholder={field.placeholder}
                    value={String(values[field.key] ?? field.value)}
                    disabled={action.pending}
                    onChange={(event) =>
                      setValues((current) => ({ ...current, [field.key]: event.target.value }))
                    }
                  />
                );
              })}
            </div>
          )}

          {view.toolsets.length > 0 && (
            <div className="toolset-section">
              <div className="toolset-section-head">
                <span className="caption numeric">
                  工具集（已启用 {toolsets.length}/{view.toolsets.length} 组 · {enabledToolCount}{" "}
                  个只读工具）
                </span>
                <div className="toolset-section-actions">
                  <Button
                    variant="ghost"
                    disabled={action.pending || toolsets.length === view.toolsets.length}
                    onClick={() => setToolsets(view.toolsets.map((group) => group.id))}
                  >
                    全选
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={action.pending || toolsets.length === 0}
                    onClick={() => setToolsets([])}
                  >
                    全不选
                  </Button>
                  {groupedToolsetIds.length > 0 && (
                    <Button
                      variant="ghost"
                      onClick={() => setAllGroupsExpanded(!allGroupsExpanded)}
                    >
                      {allGroupsExpanded ? "收起全部" : "展开全部"}
                    </Button>
                  )}
                </div>
              </div>
              <div className="toolset-list">
                {view.toolsets.map((group) => {
                  const groupTools = view.tools.filter((tool) => tool.toolset === group.id);
                  const checked = toolsets.includes(group.id);
                  const open = Boolean(expandedGroups[group.id]);
                  return (
                    <div
                      className={`toolset-card${open ? " is-open" : ""}${checked ? "" : " is-disabled"}`}
                      key={group.id}
                    >
                      <div className="toolset-card-bar">
                        <div className="toolset-card-check">
                          <Checkbox
                            label={group.label}
                            checked={checked}
                            disabled={action.pending}
                            onChange={(event) => toggleToolset(group.id, event.target.checked)}
                          />
                        </div>
                        {groupTools.length > 0 && (
                          <button
                            type="button"
                            className="toolset-card-toggle"
                            aria-expanded={open}
                            onClick={() => toggleGroupExpand(group.id)}
                          >
                            <span className="numeric">{groupTools.length} 个工具</span>
                            {open ? (
                              <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                            )}
                          </button>
                        )}
                      </div>
                      {open && groupTools.length > 0 && (
                        <div className="toolset-card-body">
                          <ul className="tool-card-grid">
                            {groupTools.map((tool) => (
                              <li className="tool-chip-card word-wrap" key={tool.name}>
                                <code>{tool.name}</code>
                                <p className="caption tool-chip-desc" title={tool.description}>
                                  {tool.description}
                                </p>
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {ungroupedTools.length > 0 && (
            <div className="mcp-collapsible">
              <button
                type="button"
                className="mcp-collapsible-head"
                aria-expanded={toolsExpanded}
                onClick={() => setToolsExpanded((open) => !open)}
              >
                <span className="numeric">内置工具（{ungroupedTools.length} 个）</span>
                {toolsExpanded ? (
                  <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
              {toolsExpanded && (
                <div className="mcp-collapsible-body">
                  <ul className="tool-card-grid">
                    {ungroupedTools.map((tool) => (
                      <li className="tool-chip-card word-wrap" key={tool.name}>
                        <code>{tool.name}</code>
                        <p className="caption tool-chip-desc" title={tool.description}>
                          {tool.description}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <ActionFeedback error={action.error} success={action.success} />
        </div>
      </Section>
      {view.enabled &&
        view.uiViews?.map((uiView) => (
          <McpUiViewHost
            key={`${view.id}:${view.revision}:${uiView.id}`}
            api={api}
            mcpId={view.id}
            viewId={uiView.id}
          />
        ))}
    </>
  );
}
