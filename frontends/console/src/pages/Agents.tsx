import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUp, Bot, Plus, RefreshCw, X } from "lucide-react";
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
import { Checkbox, Input } from "../components/ui/Fields.js";
import { ModelSelect } from "../components/ModelSelect.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";

export function Agents({ api }: { api: ApiClient }) {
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
        description="为每个 Agent 选择模型和执行预算。保存只影响后续调用，不会替换已发出的请求。"
        action={
          <Button variant="ghost" onClick={resource.refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新配置
          </Button>
        }
      />
      <div className="stack" aria-busy={resource.loading}>
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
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
            <div className="agent-settings-content">
              {agents.map((agent) => (
                <div key={agent.id} hidden={agent.id !== current.id}>
                  <AgentEditor
                    agent={agent}
                    models={data.models}
                    providers={data.providers}
                    api={api}
                    refresh={resource.refresh}
                  />
                  {agent.id === current.id && agent.id !== "system.guard" && (
                    <AgentMcpEditor id={agent.id} api={api} />
                  )}
                </div>
              ))}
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
    </>
  );

  function renderAgent(agent: AgentView) {
    return (
      <Button
        key={agent.id}
        variant="ghost"
        aria-pressed={agent.id === current?.id}
        onClick={() => setActiveId(agent.id)}
      >
        <span className="agent-nav-identity word-wrap">
          <span>{agent.name}</span>
          <code className="caption">{agent.id}</code>
        </span>
      </Button>
    );
  }
}

function AgentMcpEditor({ id, api }: { id: string; api: ApiClient }) {
  const resource = useResource(useCallback(() => api.agentMcp(id), [api, id]));
  const [draft, setDraft] = useState<string[] | null>(null);
  const action = useAction();
  const data = resource.data;
  const selected = draft ?? data?.toolIds ?? [];
  const choices = data
    ? [
        ...data.tools,
        ...data.toolIds
          .filter((toolId) => !data.tools.some((tool) => tool.id === toolId))
          .map((toolId) => ({ id: toolId, name: toolId, server: "已移除", available: false })),
      ]
    : [];
  return (
    <Section title="MCP 工具" description="所有 Agent 共用工具目录，只使用此处勾选且可用的工具。">
      <div className="surface-body compact-stack">
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        {!data && resource.loading && <Skeleton rows={3} />}
        {choices.map((tool) => (
          <Checkbox
            key={tool.id}
            label={`${tool.name} · ${tool.server}${tool.available ? "" : "（不可用）"}`}
            checked={selected.includes(tool.id)}
            disabled={action.pending || (!tool.available && !selected.includes(tool.id))}
            onChange={(event) =>
              setDraft(
                event.target.checked
                  ? [...selected, tool.id]
                  : selected.filter((value) => value !== tool.id),
              )
            }
          />
        ))}
        {data && (
          <Button
            disabled={!draft || action.pending}
            onClick={async () => {
              const result = await action.execute(
                () => api.saveAgentMcp(id, { revision: data.revision, toolIds: selected }),
                "MCP 工具选择已保存",
              );
              if (result.ok) {
                resource.refresh();
                setDraft(result.value.toolIds);
              }
            }}
          >
            保存 MCP 工具选择
          </Button>
        )}
        <ActionFeedback error={action.error} success={action.success} />
      </div>
    </Section>
  );
}

function AgentEditor({
  agent,
  models,
  providers,
  api,
  refresh,
}: {
  agent: AgentView;
  models: ModelView[];
  providers: ProviderView[];
  api: ApiClient;
  refresh(): void;
}) {
  const [binding, setBinding] = useState<AgentBinding>(agent.binding);
  const [saved, setSaved] = useState<AgentBinding>(agent.binding);
  const [validation, setValidation] = useState<string | null>(null);
  const action = useAction();
  // A configuration revision updates state without remounting controls or losing focus.
  useEffect(() => {
    setBinding(agent.binding);
    setSaved(agent.binding);
  }, [agent.binding.revision, agent.inheritsModels && agent.binding.models.join("\0")]);
  const dirty = JSON.stringify(binding) !== JSON.stringify(saved);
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
        <fieldset disabled={action.pending}>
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
                if (nextModel) update({ ...binding, models: [...binding.models, nextModel.id] });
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
            <h3>生成参数</h3>
            <div className="setting-row">
              <div>
                <p className="setting-label">温度</p>
                <p>留空使用模型默认值；部分模型不接受自定义温度。</p>
              </div>
              <Input
                label="温度值"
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
            </div>
          </div>
          <div className="settings-group">
            <h3>执行预算</h3>
            <p>这些上限用于控制单次生成，避免请求长时间占用资源。</p>
            <div className="setting-row">
              <div>
                <p className="setting-label">执行超时</p>
                <p>允许范围 0.1 至 300 秒。</p>
              </div>
              <Input
                label="超时（秒）"
                type="number"
                min={0.1}
                max={300}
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
            </div>
            <div className="setting-row">
              <div>
                <p className="setting-label">输出 token 上限</p>
                <p>允许范围 16 至 32,768 token。</p>
              </div>
              <Input
                label="输出 token"
                type="number"
                min={16}
                max={32768}
                required
                value={binding.budget.maxOutputTokens}
                onChange={(event) =>
                  update({
                    ...binding,
                    budget: { ...binding.budget, maxOutputTokens: Number(event.target.value) },
                  })
                }
              />
            </div>
            <div className="setting-row">
              <div>
                <p className="setting-label">输出字符上限</p>
                <p>独立于供应商 token 计数的硬限制。</p>
              </div>
              <Input
                label="输出字符数"
                type="number"
                min={100}
                max={200000}
                required
                value={binding.budget.maxOutputCharacters}
                onChange={(event) =>
                  update({
                    ...binding,
                    budget: {
                      ...binding.budget,
                      maxOutputCharacters: Number(event.target.value),
                    },
                  })
                }
              />
            </div>
          </div>
        </fieldset>
        {(action.error || action.success || validation) && (
          <div className="surface-body">
            <ActionFeedback error={validation ?? action.error} success={action.success} />
          </div>
        )}
        <div className="save-bar">
          <span className="caption numeric">
            版本 {saved.revision} · {dirty ? "有未保存的修改" : "配置已同步"}
          </span>
          <div className="row">
            <Button
              disabled={!dirty || action.pending}
              onClick={() => {
                setBinding(saved);
                action.reset();
                setValidation(null);
              }}
            >
              撤销修改
            </Button>
            <Button type="submit" variant="primary" disabled={!dirty} loading={action.pending}>
              {action.pending ? "正在保存配置" : "保存配置"}
            </Button>
          </div>
        </div>
      </Section>
    </form>
  );
}
