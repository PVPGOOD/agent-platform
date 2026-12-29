import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bot,
  ChevronDown,
  ChevronRight,
  Plus,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import {
  agentBindingSchema,
  type AgentBinding,
  type AgentView,
  type ApiClient,
  type ModelView,
  type ProviderView,
} from "@agent-platform/api-contracts";
import { PageHeader, Section, ActionFeedback } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Checkbox, Input } from "../components/ui/Fields.js";
import { Select } from "../components/ui/Select.js";
import { ModelSelect } from "../components/ModelSelect.js";
import { PersonaSection } from "./agents/PersonaSection.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";

export function Agents({
  api,
  onDirtyChange,
  confirmDiscard,
}: {
  api: ApiClient;
  onDirtyChange(dirty: boolean): void;
  confirmDiscard(proceed: () => void): void;
}) {
  const resource = useResource(
    useCallback(async () => {
      const [agents, models, providers] = await Promise.all([
        api.agents(),
        api.models(),
        api.providers(),
      ]);
      return { agents, models, providers };
    }, [api]),
    undefined,
    { scope: api, key: "agents" },
  );
  const [activeId, setActiveId] = useState<string | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const [bindingDirty, setBindingDirty] = useState(false);
  const [mcpDirty, setMcpDirty] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const resetAction = useAction();
  useEffect(() => {
    onDirtyChange(bindingDirty || mcpDirty);
  }, [bindingDirty, mcpDirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  const clearDirty = () => {
    setBindingDirty(false);
    setMcpDirty(false);
  };
  const refresh = () =>
    confirmDiscard(() => {
      clearDirty();
      resetAction.reset();
      setEditorVersion((value) => value + 1);
      resource.refresh();
    });
  const confirmResetAll = async () => {
    const result = await resetAction.execute(
      () => api.resetDefaultConfiguration("all"),
      "已恢复所有默认配置（保留供应商、模型、主 Agent 绑定与加密凭据）。",
    );
    if (result.ok) {
      setResetOpen(false);
      clearDirty();
      setEditorVersion((value) => value + 1);
      resource.refresh();
    }
  };
  const data = resource.data;
  const agents = data?.agents ?? [];
  const current = agents.find((agent) => agent.id === activeId) ?? agents[0];
  const mainAgents = agents.filter((agent) => agent.id.endsWith(".main"));
  const otherAgents = agents.filter(
    (agent) => !agent.id.endsWith(".main") && agent.id !== "system.guard",
  );
  const guard = agents.find((agent) => agent.id === "system.guard");
  return (
    <>
      <PageHeader
        title="Agent 配置"
        action={
          <div className="row wrap">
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
            <Button variant="ghost" onClick={refresh}>
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
              刷新配置
            </Button>
          </div>
        }
      />
      <div className="stack" aria-busy={resource.loading}>
        {(resetAction.error || resetAction.success) && (
          <ActionFeedback error={resetAction.error} success={resetAction.success} />
        )}
        {resource.error && <LoadError message={resource.error} retry={refresh} />}
        {!resource.data && resource.loading && (
          <Section title="加载 Agent 配置">
            <div className="surface-body">
              <Skeleton rows={5} />
            </div>
          </Section>
        )}
        {data && current && (
          <div className="agent-settings-layout">
            <nav className="surface agent-settings-nav" aria-label="Agent 列表">
              <div className="model-group-nav" role="group" aria-label="主 Agent">
                <p className="caption agent-nav-heading">主 Agent</p>
                {mainAgents.map(renderAgent)}
              </div>
              <div className="model-group-nav" role="group" aria-label="其他可配置 Agent">
                <p className="caption agent-nav-heading">Subagent 与其他 Agent</p>
                {otherAgents.length ? (
                  otherAgents.map(renderAgent)
                ) : (
                  <p className="caption agent-nav-heading">暂无其他可配置 Agent。</p>
                )}
              </div>
              {guard && (
                <div className="model-group-nav" role="group" aria-label="安全配置">
                  <p className="caption agent-nav-heading">安全配置</p>
                  {renderAgent(guard)}
                </div>
              )}
            </nav>
            <div
              className="agent-settings-content compact-stack"
              key={`${current.id}:${editorVersion}`}
            >
              <AgentEditor
                agent={current}
                models={data.models}
                providers={data.providers}
                api={api}
                refresh={resource.refresh}
                onDirtyChange={setBindingDirty}
                confirmDiscard={confirmDiscard}
              />
              {current.id !== "system.guard" &&
                current.id !== "system.memory" &&
                current.id !== "system.router" && (
                  <AgentMcpEditor id={current.id} api={api} onDirtyChange={setMcpDirty} />
                )}
            </div>
          </div>
        )}
        {resource.data && !resource.data.agents.length && (
          <Section title="Agent">
            <EmptyState
              icon={Bot}
              title="当前没有可配置的 Agent"
              description="启用后端的领域 Agent 后，可在这里配置模型。"
              action={<Button onClick={resource.refresh}>重新加载配置</Button>}
            />
          </Section>
        )}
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

  function renderAgent(agent: AgentView) {
    return (
      <Button
        key={agent.id}
        variant="ghost"
        aria-pressed={agent.id === current?.id}
        onClick={() => {
          if (agent.id === current?.id) return;
          confirmDiscard(() => {
            clearDirty();
            setActiveId(agent.id);
          });
        }}
      >
        <span className="agent-nav-identity word-wrap">
          <span>{agent.name}</span>
          <code className="caption">{agent.id}</code>
        </span>
      </Button>
    );
  }
}

function AgentMcpEditor({
  id,
  api,
  onDirtyChange,
}: {
  id: string;
  api: ApiClient;
  onDirtyChange(dirty: boolean): void;
}) {
  const resource = useResource(useCallback(() => api.agentMcp(id), [api, id]));
  const [draft, setDraft] = useState<string[] | null>(null);
  const [panelOpen, setPanelOpen] = useState(false);
  const [expandedServers, setExpandedServers] = useState<Record<string, boolean>>({});
  const action = useAction();
  const data = resource.data;
  const selected = draft ?? data?.toolIds ?? [];
  const dirty = Boolean(
    data &&
    (selected.length !== data.toolIds.length ||
      selected.some((toolId) => !data.toolIds.includes(toolId))),
  );
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const choices = data
    ? [
        ...data.tools,
        ...data.toolIds
          .filter((toolId) => !data.tools.some((tool) => tool.id === toolId))
          .map((toolId) => ({ id: toolId, name: toolId, server: "已移除", available: false })),
      ]
    : [];
  const grouped: { server: string; tools: typeof choices }[] = [];
  for (const tool of choices) {
    const server = tool.server.split(" · ")[0] ?? tool.server;
    const existing = grouped.find((item) => item.server === server);
    if (existing) existing.tools.push(tool);
    else grouped.push({ server, tools: [tool] });
  }
  const allExpanded =
    grouped.length > 0 && grouped.every((group) => Boolean(expandedServers[group.server]));
  const toggleGroup = (tools: typeof choices, checked: boolean) => {
    const selectableIds = tools
      .filter((tool) => tool.available || selected.includes(tool.id))
      .map((tool) => tool.id);
    if (!selectableIds.length) return;
    if (checked) {
      const addable = tools.filter((tool) => tool.available).map((tool) => tool.id);
      setDraft([...new Set([...selected, ...addable])]);
    } else {
      const removeSet = new Set(selectableIds);
      setDraft(selected.filter((value) => !removeSet.has(value)));
    }
  };
  return (
    <Section
      title="MCP 工具"
      description="仅在此处维护 Agent 的工具分配；默认收起以聚焦模型配置。"
      action={
        data && (
          <div className="row wrap">
            <Badge tone={data.usesDefault ? "success" : "neutral"}>
              {data.usesDefault ? "跟随默认" : "已自定义"}
            </Badge>
            {(data.autoServers?.length ?? 0) > 0 && (
              <Badge tone="neutral">自动同步：{data.autoServers!.join(", ")}</Badge>
            )}
            <Button variant="ghost" onClick={() => setPanelOpen((value) => !value)}>
              {panelOpen ? (
                <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
              )}
              {panelOpen ? "收起工具" : `展开工具 (${selected.length}/${choices.length})`}
            </Button>
            {(panelOpen || dirty) && (
              <Button
                disabled={!dirty || action.pending}
                onClick={async () => {
                  const result = await action.execute(
                    () =>
                      api.saveAgentMcp(id, {
                        revision: data.revision,
                        toolIds: selected,
                        ...(data.autoServers ? { autoServers: data.autoServers } : {}),
                      }),
                    "MCP 工具选择已保存",
                  );
                  if (result.ok) {
                    setDraft(null);
                    resource.refresh();
                  }
                }}
              >
                保存 MCP 工具选择
              </Button>
            )}
          </div>
        )
      }
    >
      {panelOpen && (
        <div className="surface-body compact-stack">
          {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
          {!data && resource.loading && <Skeleton rows={3} />}
          {data && grouped.length > 0 && (
            <div className="toolset-section">
              <div className="toolset-section-head">
                <span className="caption numeric">
                  已选 {selected.length}/{choices.length} 个工具 · {grouped.length} 组服务
                </span>
                <div className="toolset-section-actions">
                  <Button
                    variant="ghost"
                    onClick={() =>
                      setExpandedServers(
                        Object.fromEntries(grouped.map((group) => [group.server, !allExpanded])),
                      )
                    }
                  >
                    {allExpanded ? "收起全部" : "展开全部"}
                  </Button>
                </div>
              </div>
              <div className="toolset-list">
                {grouped.map((group) => {
                  const selectedInGroup = group.tools.filter((tool) =>
                    selected.includes(tool.id),
                  ).length;
                  const availableInGroup = group.tools.filter((tool) => tool.available).length;
                  const open = Boolean(expandedServers[group.server]);
                  const groupChecked =
                    availableInGroup > 0
                      ? group.tools
                          .filter((tool) => tool.available)
                          .every((tool) => selected.includes(tool.id))
                      : selectedInGroup > 0;
                  return (
                    <div
                      className={`toolset-card${open ? " is-open" : ""}${availableInGroup === 0 && selectedInGroup === 0 ? " is-disabled" : ""}`}
                      key={group.server}
                    >
                      <div className="toolset-card-bar">
                        <div className="toolset-card-check">
                          <Checkbox
                            label={`${group.server}${availableInGroup === 0 ? "（服务未启用）" : ""}`}
                            checked={groupChecked}
                            disabled={
                              action.pending || (availableInGroup === 0 && selectedInGroup === 0)
                            }
                            onChange={(event) => toggleGroup(group.tools, event.target.checked)}
                          />
                        </div>
                        <button
                          type="button"
                          className="toolset-card-toggle"
                          aria-expanded={open}
                          onClick={() =>
                            setExpandedServers((current) => ({
                              ...current,
                              [group.server]: !current[group.server],
                            }))
                          }
                        >
                          <span className="numeric">
                            {selectedInGroup}/{group.tools.length}
                          </span>
                          {open ? (
                            <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
                          )}
                        </button>
                      </div>
                      {open && (
                        <div className="toolset-card-body">
                          <div className="agent-mcp-check-grid">
                            {group.tools.map((tool) => (
                              <div
                                className="agent-mcp-check-item"
                                data-unavailable={!tool.available || undefined}
                                key={tool.id}
                              >
                                <Checkbox
                                  label={`${tool.name}${tool.available ? "" : "（不可用）"}`}
                                  checked={selected.includes(tool.id)}
                                  disabled={
                                    action.pending ||
                                    (!tool.available && !selected.includes(tool.id))
                                  }
                                  onChange={(event) =>
                                    setDraft(
                                      event.target.checked
                                        ? [...selected, tool.id]
                                        : selected.filter((value) => value !== tool.id),
                                    )
                                  }
                                />
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          <ActionFeedback error={action.error} success={action.success} />
        </div>
      )}
    </Section>
  );
}

function AgentEditor({
  agent,
  models,
  providers,
  api,
  refresh,
  onDirtyChange,
  confirmDiscard,
}: {
  agent: AgentView;
  models: ModelView[];
  providers: ProviderView[];
  api: ApiClient;
  refresh(): void;
  onDirtyChange(dirty: boolean): void;
  confirmDiscard(proceed: () => void): void;
}) {
  const [binding, setBinding] = useState<AgentBinding>(agent.binding);
  const [saved, setSaved] = useState<AgentBinding>(agent.binding);
  const [validation, setValidation] = useState<string | null>(null);
  const [tab, setTab] = useState<"general" | "persona">("general");
  const action = useAction();
  // A configuration revision updates state without remounting controls or losing focus.
  useEffect(() => {
    setBinding(agent.binding);
    setSaved(agent.binding);
  }, [agent.binding.revision, agent.inheritsModels && agent.binding.models.join("\0")]);
  const dirty = JSON.stringify(binding) !== JSON.stringify(saved);
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  const available = models.filter((model) =>
    providers.some((provider) => provider.id === model.connectionId && provider.enabled),
  );
  const nextModel = available.find((model) => !binding.models.includes(model.id));
  const availableIds = new Set(available.map((model) => model.id));
  const unavailable = binding.models.some((modelId) => !availableIds.has(modelId));
  const update = (value: AgentBinding) => {
    setBinding(value);
    setValidation(null);
    action.reset();
  };
  const reorder = (index: number, direction: number) => {
    const order = [...binding.models];
    const target = index + direction;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target]!, order[index]!];
    update({ ...binding, models: order });
  };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!dirty || action.pending) return;
    if (unavailable) {
      setValidation("请替换或移除不可用的模型，再保存配置。");
      return;
    }
    const parsed = agentBindingSchema.safeParse(binding);
    if (!parsed.success) {
      setValidation("请检查模型是否重复，以及预算与温度是否在允许范围内。");
      return;
    }
    const result = await action.execute(
      () => api.bindAgent(agent.id, parsed.data),
      "配置已保存。后续调用将使用此模型顺序和预算。",
    );
    if (result.ok) {
      setBinding(result.value.binding);
      setSaved(result.value.binding);
      refresh();
    }
  }
  return (
    <form onSubmit={(event) => void submit(event)}>
      <Section
        title={agent.name}
        description={agent.description}
        action={<Badge>{agent.purpose}</Badge>}
      >
        <div className="save-bar">
          <div className="row wrap">
            {agent.id === "chat.main" && (
              <div className="memory-tabs" role="tablist" aria-label="主 Agent 配置分类">
                <button
                  type="button"
                  role="tab"
                  className="memory-tab"
                  aria-selected={tab === "general"}
                  onClick={() => setTab("general")}
                >
                  模型与预算
                </button>
                <button
                  type="button"
                  role="tab"
                  className="memory-tab"
                  aria-selected={tab === "persona"}
                  onClick={() => setTab("persona")}
                >
                  人设与表达
                </button>
              </div>
            )}
            <span className="caption numeric">
              版本 {saved.revision} · {dirty ? "有未保存的修改" : "配置已同步"}
            </span>
          </div>
          <div className="row wrap">
            <Button
              disabled={!dirty || action.pending}
              onClick={() =>
                confirmDiscard(() => {
                  setBinding(saved);
                  action.reset();
                  setValidation(null);
                })
              }
            >
              撤销修改
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={!dirty || action.pending}
              loading={action.pending}
            >
              {action.pending ? "正在保存配置" : "保存配置"}
            </Button>
          </div>
        </div>
        {(action.error || action.success || validation) && (
          <div className="surface-body agent-save-feedback">
            <ActionFeedback error={validation ?? action.error} success={action.success} />
          </div>
        )}
        <fieldset disabled={action.pending}>
          {agent.id === "chat.main" && tab === "persona" ? (
            <PersonaSection
              persona={binding.persona}
              responseSegment={binding.responseSegment}
              onChangePersona={(persona) => update({ ...binding, persona })}
              onChangeSegment={(responseSegment) => update({ ...binding, responseSegment })}
              resetting={action.pending}
              onResetPersona={() => {
                void (async () => {
                  const result = await action.execute(
                    () => api.resetDefaultConfiguration("persona"),
                    "已恢复默认 ATRI 人设与流式分段配置。",
                  );
                  if (result.ok) {
                    const updatedMain = result.value.agents.find((item) => item.id === agent.id);
                    if (updatedMain) {
                      setBinding(updatedMain.binding);
                      setSaved(updatedMain.binding);
                    }
                    refresh();
                  }
                })();
              }}
            />
          ) : (
            <>
              {agent.id === "system.guard" && (
                <div className="settings-group">
                  <h3>全局模型审核</h3>
                  <Checkbox
                    label="启用工具守卫模型"
                    checked={binding.guardEnabled ?? false}
                    onChange={(event) => update({ ...binding, guardEnabled: event.target.checked })}
                  />
                  <p>
                    默认关闭。关闭后 Mock、真实连接器和只读 MCP
                    不调用守卫模型；权限、工具白名单、参数校验和外部副作用限制不变。
                  </p>
                </div>
              )}
              <div className="settings-group">
                <h3>模型与回退</h3>
                {agent.inheritsModels && <p>当前继承主 Agent 的模型顺序；保存后使用独立配置。</p>}
                <p>按顺序尝试可用模型。输出已经开始后发生中断，不会自动切换模型。</p>
                {binding.models.map((modelId, index) => (
                  <div className="model-order" key={`${agent.id}-slot-${index}`}>
                    <span className="numeric">{String(index + 1).padStart(2, "0")}</span>
                    <ModelSelect
                      label={index === 0 ? "首选模型" : `回退模型 ${index}`}
                      value={modelId}
                      onValueChange={(nextValue) =>
                        update({
                          ...binding,
                          models: binding.models.map((value, slot) =>
                            slot === index ? nextValue : value,
                          ),
                        })
                      }
                      models={models}
                      providers={providers}
                      assignedIds={binding.models}
                      disabled={action.pending}
                    />
                    <div className="row">
                      <Button
                        variant="ghost"
                        iconOnly
                        aria-label={`上移模型 ${index + 1}`}
                        disabled={index === 0}
                        onClick={() => reorder(index, -1)}
                      >
                        <ArrowUp size={16} strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        iconOnly
                        aria-label={`下移模型 ${index + 1}`}
                        disabled={index === binding.models.length - 1}
                        onClick={() => reorder(index, 1)}
                      >
                        <ArrowDown size={16} strokeWidth={1.75} aria-hidden="true" />
                      </Button>
                      {index > 0 && (
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label={`移除回退模型 ${index}`}
                          onClick={() =>
                            update({
                              ...binding,
                              models: binding.models.filter((_, slot) => slot !== index),
                            })
                          }
                        >
                          <X size={16} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
                <Button
                  onClick={() => {
                    if (nextModel)
                      update({ ...binding, models: [...binding.models, nextModel.id] });
                  }}
                  disabled={!nextModel || binding.models.length >= 5}
                >
                  <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                  添加回退模型
                </Button>
                {!nextModel && (
                  <p className="caption" style={{ marginTop: "var(--space-3)" }}>
                    没有更多可用模型。请先在供应商与模型页面添加并启用连接。
                  </p>
                )}
                {binding.models.length >= 5 && <p className="caption">最多配置 5 个模型。</p>}
                {unavailable && (
                  <p className="caption">当前配置包含已禁用或不存在的模型，保存前请替换或移除。</p>
                )}
              </div>
              <div className="settings-group">
                <h3>生成参数与执行预算</h3>
                <div className="agent-parameter-grid">
                  <Select
                    label="推理强度"
                    description="关闭思考适用于 OpenAI、Gemini、Grok 等；不支持关闭的模型请选低。"
                    value={binding.reasoningEffort ?? "default"}
                    onValueChange={(value) =>
                      update({
                        ...binding,
                        reasoningEffort:
                          value === "default"
                            ? null
                            : (value as "none" | "low" | "medium" | "high"),
                      })
                    }
                    options={[
                      { value: "default", label: "模型默认" },
                      { value: "none", label: "关闭（不思考）" },
                      { value: "low", label: "低" },
                      { value: "medium", label: "中" },
                      { value: "high", label: "高" },
                    ]}
                  />
                  <Input
                    label="温度"
                    description="留空使用模型默认值。"
                    type="number"
                    min={0}
                    max={2}
                    step={0.1}
                    value={binding.temperature ?? ""}
                    placeholder="模型默认"
                    onChange={(event) =>
                      update({
                        ...binding,
                        temperature: event.target.value === "" ? null : Number(event.target.value),
                      })
                    }
                  />
                  <Input
                    label="超时（秒）"
                    description="允许范围 0.1 至 1,800 秒，各 Agent 独立生效。"
                    type="number"
                    min={0.1}
                    max={1800}
                    step={0.1}
                    required
                    value={binding.budget.wallMs / 1000}
                    onChange={(event) =>
                      update({
                        ...binding,
                        budget: {
                          ...binding.budget,
                          wallMs: Math.round(Number(event.target.value) * 1000),
                        },
                      })
                    }
                  />
                  <Input
                    label="单次输出 token 上限"
                    description="留空交由模型默认上限；显式限制范围 16 至 131,072。"
                    type="number"
                    min={16}
                    max={131072}
                    value={binding.budget.maxOutputTokens ?? ""}
                    placeholder="模型默认（不限制）"
                    onChange={(event) => {
                      const next = { ...binding.budget };
                      if (event.target.value === "") delete next.maxOutputTokens;
                      else next.maxOutputTokens = Number(event.target.value);
                      update({ ...binding, budget: next });
                    }}
                  />
                  {agent.id === "chat.main" && (
                    <Input
                      label="工作上下文上限"
                      description="仅主 Agent 生效：默认 256,000 token，不超过模型原生窗口（75% 自动压缩）。"
                      type="number"
                      min={1024}
                      max={10000000}
                      step={1024}
                      value={binding.budget.maxContextTokens ?? ""}
                      placeholder="256000"
                      onChange={(event) => {
                        const next = { ...binding.budget };
                        if (event.target.value === "") delete next.maxContextTokens;
                        else next.maxContextTokens = Number(event.target.value);
                        update({ ...binding, budget: next });
                      }}
                    />
                  )}
                  <Input
                    label="输出字符兜底上限"
                    description="防异常无限流的兜底保护，留空默认 200,000 字符。"
                    type="number"
                    min={100}
                    max={1000000}
                    value={binding.budget.maxOutputCharacters ?? ""}
                    placeholder="200000（默认兜底）"
                    onChange={(event) => {
                      const next = { ...binding.budget };
                      if (event.target.value === "") delete next.maxOutputCharacters;
                      else next.maxOutputCharacters = Number(event.target.value);
                      update({ ...binding, budget: next });
                    }}
                  />
                </div>
              </div>
            </>
          )}
        </fieldset>
      </Section>
    </form>
  );
}
