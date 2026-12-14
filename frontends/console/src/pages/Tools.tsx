import { useCallback, useState } from "react";
import { GitBranch, Globe, List, Plug, Search, Terminal, Wrench } from "lucide-react";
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
import { InfoFeedsPreviewPanel } from "../components/InfoFeedsPreview.js";
import { Button } from "../components/ui/Button.js";
import { Badge, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Checkbox, Input, PasswordField } from "../components/ui/Fields.js";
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
  const data = resource.data;
  const navItems = [
    { id: "search", label: "联网搜索", icon: Search },
    ...(data?.builtins ?? []).map((item) => ({
      id: item.id,
      label: item.navLabel,
      icon: builtinIcons[item.icon] ?? Wrench,
    })),
    { id: "catalog", label: "工具列表", icon: List },
    { id: "external", label: "外部 MCP", icon: Plug },
  ];
  const active = navItems.find(({ id }) => id === section)?.id ?? navItems[0]!.id;
  return (
    <>
      <PageHeader title="工具与 MCP" description="查看已注册的工具，配置内置与外部 MCP 服务。" />
      <div className="tools-layout">
        <nav className="surface tools-nav" aria-label="工具与 MCP 子导航">
          <div className="model-group-nav">
            {navItems.map(({ id, label, icon: Icon }) => (
              <a
                key={id}
                href={`#tools/${id}`}
                className="ui-button ui-button--ghost ui-button--rounded"
                aria-current={active === id ? "page" : undefined}
              >
                <span className="model-group-brand">
                  <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                  {label}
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
              {data.builtins.map((builtin) => (
                <div key={builtin.id} hidden={active !== builtin.id}>
                  <BuiltinMcpPanel
                    key={`${builtin.id}:${builtin.revision}`}
                    view={builtin}
                    api={api}
                    refresh={resource.refresh}
                  />
                  {builtin.id === "info-feeds" && active === "info-feeds" && (
                    <InfoFeedsPreviewPanel api={api} enabled={builtin.enabled} />
                  )}
                </div>
              ))}
              <div hidden={active !== "catalog"}>
                <Section title="主 Agent 工具列表" description="实际调用仍受角色权限和守卫检查。">
                  <ul className="surface-body tools-list">
                    {!data.tools.length && <li>当前没有已注册的工具。</li>}
                    {data.tools.map((tool) => (
                      <li className="word-wrap" key={tool.name}>
                        <code>{tool.name}</code>
                        <p className="caption">{tool.description}</p>
                      </li>
                    ))}
                  </ul>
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
      description="Exa 与 Tavily 并行检索；供应商失败时保留另一家的结果。密钥加密保存，不会回显。"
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
          <Checkbox
            label="将 web_search 设为可选工具"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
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
                    <Badge>{saved.length ? `已保存 ${saved.length} 条` : "未配置"}</Badge>
                  </div>
                  {!draft[id].length && <p className="caption">还没有密钥，可在下方添加。</p>}
                  {draft[id].map((row, index) => {
                    const credential = saved.find((entry) => entry.id === row.id);
                    const name = `${label} API Key ${index + 1}`;
                    return (
                      <div className="search-key compact-stack" key={row.rowId}>
                        <PasswordField
                          label={name}
                          autoComplete="off"
                          maxLength={512}
                          placeholder={credential ? "****************" : "输入密钥"}
                          description={credential ? "留空保留；输入新密钥可替换。" : undefined}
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
                          <div className="row wrap">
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
                            {credential.checkedAt && (
                              <span className="caption">
                                上次检查：{new Date(credential.checkedAt).toLocaleString()}
                              </span>
                            )}
                          </div>
                        )}
                        <div className="row wrap">
                          {credential && (
                            <Button
                              aria-label={`检查 ${name}`}
                              onClick={() => check({ provider: id, credentialId: credential.id })}
                            >
                              检查此密钥
                            </Button>
                          )}
                          <Button
                            aria-label={`移除 ${name}`}
                            onClick={() =>
                              update(draft[id].filter((entry) => entry.rowId !== row.rowId))
                            }
                          >
                            移除
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                  <div className="row wrap">
                    <Button
                      disabled={draft[id].length >= maxSearchKeys}
                      onClick={() =>
                        update([...draft[id], { rowId: crypto.randomUUID(), key: "" }])
                      }
                    >
                      添加 {label} 密钥
                    </Button>
                    <Button disabled={!saved.length} onClick={() => check({ provider: id })}>
                      检查 {label} 全部
                    </Button>
                  </div>
                </section>
              );
            })}
          </div>
          <div className="row wrap">
            <Button type="submit" variant="primary" disabled={!dirty || incomplete}>
              保存配置
            </Button>
            <Button
              disabled={!searchProviders.some((id) => view.providers[id].credentials.length)}
              onClick={() => check({})}
            >
              检查全部密钥
            </Button>
          </div>
        </fieldset>
        <p className="caption">
          每家最多 {maxSearchKeys}{" "}
          条。新增、替换和移除在保存后生效；健康检查只检查已保存的密钥，每条发送一次测试搜索。
        </p>
        <ActionFeedback error={action.error} success={action.success} />
        {healthSummary && <p role="status">{healthSummary}</p>}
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
  const required = Array.isArray(tool.inputSchema.required)
    ? tool.inputSchema.required.filter((item): item is string => typeof item === "string")
    : [];
  const fields =
    tool.inputSchema.properties && typeof tool.inputSchema.properties === "object"
      ? Object.keys(tool.inputSchema.properties)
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

function BuiltinMcpPanel({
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

  return (
    <Section
      title={view.title}
      description={view.description}
      action={
        <div className="row">
          {view.supportsCheck && (
            <Button variant="ghost" disabled={action.pending} onClick={() => void check()}>
              检查状态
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
      <div className="surface-body stack">
        <div className="row wrap">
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

        {view.fields.map((field) => {
          if (field.kind === "secret") {
            const cleared = Boolean(clearedSecrets[field.key]);
            return (
              <div className="compact-stack" key={field.key}>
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
                )}
              </div>
            );
          }
          if (field.kind === "boolean") {
            return (
              <Checkbox
                key={field.key}
                label={field.label}
                checked={Boolean(values[field.key])}
                disabled={action.pending}
                onChange={(event) =>
                  setValues((current) => ({ ...current, [field.key]: event.target.checked }))
                }
              />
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

        {view.toolsets.length > 0 ? (
          <div className="compact-stack">
            <span className="caption">
              工具集（已启用 {toolsets.length}/{view.toolsets.length} 组 · {enabledToolCount}{" "}
              个只读工具）
            </span>
            <div className="stack">
              {view.toolsets.map((group) => {
                const groupTools = view.tools.filter((tool) => tool.toolset === group.id);
                const checked = toolsets.includes(group.id);
                return (
                  <div className="compact-stack" key={group.id}>
                    <div className="row wrap spread">
                      <Checkbox
                        label={group.label}
                        checked={checked}
                        disabled={action.pending}
                        onChange={(event) => toggleToolset(group.id, event.target.checked)}
                      />
                      <Badge tone="neutral">{groupTools.length} 个</Badge>
                    </div>
                    <ul className="tools-list">
                      {groupTools.map((tool) => (
                        <li className="word-wrap" key={tool.name}>
                          <code>{tool.name}</code>
                          <p className="caption">{tool.description}</p>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="compact-stack">
            <span className="caption">内置工具（{view.tools.length} 个）</span>
            <ul className="tools-list">
              {view.tools.map((tool) => (
                <li className="word-wrap" key={tool.name}>
                  <code>{tool.name}</code>
                  <p className="caption">{tool.description}</p>
                </li>
              ))}
            </ul>
          </div>
        )}

        <ActionFeedback error={action.error} success={action.success} />
      </div>
    </Section>
  );
}
