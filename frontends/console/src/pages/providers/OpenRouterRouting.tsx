import { useCallback, useState } from "react";
import {
  openRouterSettingsSchema,
  type ApiClient,
  type ModelView,
  type ProviderView,
  type OpenRouterSettings,
} from "@agent-platform/api-contracts";
import { Dialog } from "../../components/ui/Dialog.js";
import { Button } from "../../components/ui/Button.js";
import { Checkbox, RadioGroup } from "../../components/ui/Fields.js";
import { X, SlidersHorizontal } from "lucide-react";

import { RouteModels } from "./RouteModels.js";
import { suggestedTags } from "../../lib/openrouter-endpoints.js";
import { UpstreamTable } from "./UpstreamTable.js";
import { Alert, LoadError, Skeleton } from "../../components/ui/Feedback.js";
import { useAction } from "../../hooks/useAction.js";
import { useResource } from "../../hooks/useResource.js";
import { formatDuration } from "../../lib/format.js";

function price(value: number | null) {
  return value == null ? "—" : `$${value.toLocaleString("en-US", { maximumFractionDigits: 10 })}`;
}

export function OpenRouterRouting({
  api,
  provider,
  models,
  initialModel,
  close,
  saved,
}: {
  api: ApiClient;
  provider: ProviderView;
  models: ModelView[];
  initialModel: ModelView;
  close(): void;
  saved(): void;
}) {
  const [multiModel, setMultiModel] = useState<string | null>(null);

  const [modelId, setModelId] = useState(
    () =>
      models.find((m) => m.remoteModelId === provider.openRouter?.modelRoutes[0]?.model)?.id ??
      initialModel.id,
  );
  const model = models.find((m) => m.id === modelId) ?? initialModel;
  const remote = model.remoteModelId;
  const [settings, setSettings] = useState(
    () => provider.openRouter ?? openRouterSettingsSchema.parse({}),
  );
  const action = useAction();
  const resource = useResource(
    useCallback(() => api.openRouterUpstreams(provider.id, remote), [api, provider.id, remote]),
  );
  const routes = new Map(settings.modelRoutes.map((route) => [route.model, route.only]));
  const only = routes.get(remote) ?? [];
  const multiple = multiModel === remote || only.length > 1;
  const endpoints = resource.data?.endpoints ?? [];
  const tags = new Set(endpoints.map((e) => e.tag));
  const recommended = suggestedTags(remote, endpoints);
  function choose(next: string[]) {
    const routes = settings.modelRoutes.filter((r) => r.model !== remote);
    if (next.length) routes.push({ model: remote, only: next });
    setSettings({ ...settings, modelRoutes: routes });
    action.reset();
  }
  function toggle(tag: string) {
    choose(only.includes(tag) ? only.filter((t) => t !== tag) : multiple ? [...only, tag] : [tag]);
  }
  async function save() {
    const result = await action.execute(
      () => api.patchProvider(provider.id, { revision: provider.revision, openRouter: settings }),
      "",
    );
    if (result.ok) saved();
  }
  return (
    <Dialog
      open
      wide="expanded"
      onClose={close}
      busy={action.pending}
      title="上游与缓存"
      description={`${provider.name} · OpenRouter · ${routes.size} 个模型已手动指定上游`}
    >
      <div className="route-panel">
        <fieldset className="route-workspace" disabled={action.pending}>
          <RouteModels
            models={models}
            routes={routes}
            model={model}
            select={(id) => {
              setModelId(id);
              setMultiModel(null);
            }}
          />
          <div className="route-detail">
            <div className="router-heading">
              <div className="word-wrap">
                <h3>{model.name}</h3>
                <p className="caption">{remote}</p>
              </div>
              <div className="router-switches">
                {recommended.length > 0 && (
                  <Button
                    disabled={only.length === 1 && only[0] === recommended[0]}
                    title={recommended[0]}
                    onClick={() => {
                      choose(recommended.slice(0, 1));
                      setMultiModel(null);
                    }}
                  >
                    锁定推荐
                  </Button>
                )}
                <Button
                  disabled={!only.length}
                  onClick={() => {
                    choose([]);
                    setMultiModel(null);
                  }}
                >
                  恢复自动
                </Button>
              </div>
            </div>
            <div className="route-chosen">
              <span>
                {only.length === 1
                  ? "已锁定"
                  : only.length
                    ? `已指定 ${only.length}`
                    : "自动路由 · 选择上游即可锁定"}
              </span>
              {only.map((t) => (
                <button type="button" key={t} aria-label={`移除 ${t}`} onClick={() => toggle(t)}>
                  {t}
                  {resource.data && !tags.has(t) ? " · 未列出" : ""}
                  <X size={13} aria-hidden="true" />
                </button>
              ))}
              {only.length === 1 && <span className="caption">不可用时不切换上游</span>}
              <Checkbox
                label="多选上游"
                checked={multiple}
                onChange={() => {
                  if (multiple && only.length > 1) choose(only.slice(0, 1));
                  setMultiModel(multiple ? null : remote);
                }}
              />
            </div>
            {resource.loading && <Skeleton rows={3} />}
            {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
            {resource.data && !endpoints.length && (
              <Alert
                tone="warning"
                title={
                  resource.data.unavailable ? "当前连接的公开端点目录不可用" : "未找到可选上游"
                }
                action={<Button onClick={resource.refresh}>重新查询</Button>}
              >
                仍可使用自动路由，或移除已保存的限制。
              </Alert>
            )}
            {endpoints.length > 0 && (
              <UpstreamTable
                key={remote}
                endpoints={endpoints}
                only={only}
                multiple={multiple}
                toggle={toggle}
                recommended={recommended}
              />
            )}
            {resource.data && (
              <details className="router-stats">
                <summary>
                  近 7 天成功执行的模型步骤 · {resource.data.stats.reduce((n, s) => n + s.calls, 0)}{" "}
                  次
                </summary>
                {!resource.data.stats.length && (
                  <p className="caption">暂无执行记录。工作台对话会计入统计，连接测试不计入。</p>
                )}
                {resource.data.stats.map((s) => (
                  <p className="caption word-wrap" key={s.name ?? ""}>
                    {s.name ?? "上游未记录"} · {s.calls} 次 · 缓存命中{" "}
                    {s.measured ? ((100 * s.hits) / s.measured).toFixed(1) + "%" : "—"} · 平均首
                    token {s.ttftMs === null ? "—" : formatDuration(s.ttftMs)} · 上报费用{" "}
                    {price(s.costUsd)}（{s.priced} 次）
                  </p>
                ))}
              </details>
            )}
          </div>
        </fieldset>
        <details className="route-settings">
          <summary>
            <SlidersHorizontal size={15} aria-hidden="true" />
            连接设置 · 所有模型
          </summary>
          <fieldset disabled={action.pending} className="compact-stack">
            <RadioGroup
              label="路由策略"
              name="sort"
              value={settings.sort}
              onChange={(v) => setSettings({ ...settings, sort: v as OpenRouterSettings["sort"] })}
              options={[
                { value: "auto", label: "官方自动" },
                { value: "price", label: "价格优先" },
                { value: "latency", label: "低延迟" },
                { value: "throughput", label: "高吞吐" },
              ]}
            />
            <div className="router-switches">
              {(
                [
                  ["sessionAffinity", "会话亲和性"],
                  ["allowFallbacks", "允许故障转移"],
                  ["explicitCache", "自动标记显式缓存"],
                ] as const
              ).map(([key, label]) => (
                <Checkbox
                  key={key}
                  label={label}
                  checked={settings[key]}
                  onChange={() => setSettings({ ...settings, [key]: !settings[key] })}
                />
              ))}
            </div>
            <p className="caption">
              单独锁定的模型不会切换上游。关闭显式标记后，上游仍可能使用隐式缓存。
            </p>
          </fieldset>
        </details>
        {action.error && <Alert tone="danger" title={action.error} />}
        <div className="form-actions">
          <Button onClick={close} disabled={action.pending}>
            取消
          </Button>
          <Button variant="primary" loading={action.pending} onClick={() => void save()}>
            保存设置
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
