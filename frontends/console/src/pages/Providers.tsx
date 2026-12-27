import { useCallback, useEffect, useState } from "react";
import { LockKeyhole, Pencil, Plug, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import type { ApiClient, ModelView, ProviderView } from "@agent-platform/api-contracts";
import { isOpenRouterConnection, modelGroup } from "@agent-platform/api-contracts";
import { PageHeader, Section, ActionFeedback } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { ModelSelect } from "../components/ModelSelect.js";
import { Dialog } from "../components/ui/Dialog.js";
import { Alert, Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useResource } from "../hooks/useResource.js";
import { useAction } from "../hooks/useAction.js";
import { formatDuration, number } from "../lib/format.js";
import { OpenRouterRouting } from "./providers/OpenRouterRouting.js";
import { ProviderEditor } from "./providers/ProviderEditor.js";
import { ModelEditor } from "./providers/ModelEditor.js";
import { matchesCatalogQuery, modelFamilies } from "../lib/model-families.js";
import { ModelBrandIcon } from "../components/ModelBrandIcon.js";
import { CatalogFamily } from "./providers/CatalogFamily.js";
import { ProviderIcon, providerTypes } from "./providers/provider-types.js";

export function Providers({ api }: { api: ApiClient }) {
  const resource = useResource(
    useCallback(async () => {
      const [providers, models] = await Promise.all([api.providers(), api.models()]);
      return { providers, models };
    }, [api]),
    undefined,
    { scope: api, key: "providers" },
  );
  const [providerEditor, setProviderEditor] = useState<ProviderView | "new" | null>(null);
  const [modelEditor, setModelEditor] = useState<ModelView | "new" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [catalogGroup, setCatalogGroup] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; error?: boolean } | null>(null);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 6500);
    return () => window.clearTimeout(timer);
  }, [toast]);
  const data = resource.data;
  const terms = catalogQuery.toLowerCase().match(/\S+/g) ?? [];
  const providerLabels = new Map(
    data?.providers.map((p) => [
      p.id,
      [p.name, providerTypes[p.adapter].label, isOpenRouterConnection(p) ? "OpenRouter" : ""].join(
        " ",
      ),
    ]),
  );
  const groups = new Map<string, ModelView[]>();
  for (const model of data?.models ?? []) {
    const group = modelGroup(model);
    if (!matchesCatalogQuery(model, group, providerLabels.get(model.connectionId) ?? "", terms))
      continue;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(model);
  }
  const catalogGroups = [...groups]
    .sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([group, models]) => [group, modelFamilies(models)] as const);
  const matchCount = [...groups.values()].reduce((n, items) => n + items.length, 0);
  const baseCount = catalogGroups.reduce((sum, [, families]) => sum + families.length, 0);
  const currentGroup = catalogGroups.find(([group]) => group === catalogGroup) ?? catalogGroups[0];
  const providerNames = new Map(data?.providers.map((provider) => [provider.id, provider.name]));
  const currentProvider =
    data?.providers.find((provider) => provider.id === activeProvider) ??
    data?.providers.find((provider) => provider.enabled) ??
    data?.providers[0];
  return (
    <>
      <PageHeader
        title="供应商与模型"
        action={
          <Button variant="primary" onClick={() => setProviderEditor("new")}>
            <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
            添加供应商
          </Button>
        }
      />
      <div className="stack" aria-busy={resource.loading}>
        {resource.error && <LoadError message={resource.error} retry={resource.refresh} />}
        <Section
          title="供应商连接"
          description={
            data
              ? `${number(data.providers.length)} 个连接 · ${number(data.providers.filter((provider) => provider.enabled).length)} 个已启用`
              : "管理访问地址、凭据和启用状态"
          }
          action={
            <Button
              variant="ghost"
              iconOnly
              aria-label="刷新供应商与模型"
              onClick={resource.refresh}
            >
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            </Button>
          }
        >
          {notice && (
            <div className="surface-body">
              <Alert tone="success" title={notice} />
            </div>
          )}
          {!data && resource.loading ? (
            <div className="surface-body">
              <Skeleton />
            </div>
          ) : data && currentProvider ? (
            <div className="model-catalog-layout">
              <nav
                className="model-group-nav model-catalog-nav model-rail-card"
                aria-label="供应商列表"
              >
                <p className="caption model-browser-sidebar-label">已配置连接</p>
                {data.providers.map((provider) => (
                  <Button
                    key={provider.id}
                    variant="ghost"
                    shape="rounded"
                    aria-pressed={provider.id === currentProvider.id}
                    onClick={() => setActiveProvider(provider.id)}
                  >
                    <span className="model-group-brand">
                      <ProviderIcon adapter={provider.adapter} />
                      <span title={provider.name}>{provider.name}</span>
                    </span>
                    <span
                      className={`status-dot ${provider.enabled ? "status-dot--on" : "status-dot--off"}`}
                      title={provider.enabled ? "已启用" : "已禁用"}
                      aria-label={provider.enabled ? "已启用" : "已禁用"}
                    />
                  </Button>
                ))}
              </nav>
              <ProviderRow
                key={currentProvider.id}
                provider={currentProvider}
                models={data.models.filter((model) => model.connectionId === currentProvider.id)}
                api={api}
                onEdit={() => setProviderEditor(currentProvider)}
                refresh={resource.refresh}
                notify={setToast}
                onDeleted={() => {
                  setNotice(`供应商「${currentProvider.name}」已删除。`);
                  setActiveProvider(null);
                  resource.refresh();
                }}
              />
            </div>
          ) : (
            !resource.error && (
              <EmptyState
                icon={Plug}
                title="还没有供应商连接"
                description="添加一个供应商，或使用本地 mock 验证消息链路。"
                action={<Button onClick={() => setProviderEditor("new")}>添加第一个连接</Button>}
              />
            )
          )}
        </Section>
        <Section
          title="模型目录"
          className="catalog-section"
          description={
            data?.models.length
              ? terms.length
                ? `匹配 ${number(matchCount)} / ${number(data.models.length)} 项配置`
                : `${number(baseCount)} 个基础模型 · ${number(data.models.length)} 项配置`
              : "按厂商查看已配置的模型和访问连接。"
          }
          action={
            <div className="catalog-actions">
              {Boolean(data?.models.length) && (
                <div className="catalog-search">
                  <Search size={16} aria-hidden="true" />
                  <input
                    className="ui-input"
                    type="search"
                    aria-label="搜索模型目录"
                    placeholder="搜索模型、ID 或供应商"
                    value={catalogQuery}
                    onChange={(e) => setCatalogQuery(e.target.value)}
                  />
                </div>
              )}
              <Button onClick={() => setModelEditor("new")} disabled={!data?.providers.length}>
                <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                添加模型
              </Button>
            </div>
          }
        >
          {!data && resource.loading ? (
            <div className="surface-body">
              <Skeleton rows={2} />
            </div>
          ) : currentGroup ? (
            <div className="model-catalog-layout model-catalog-browser">
              <nav
                className="model-group-nav model-catalog-nav model-browser-sidebar model-rail-card"
                aria-label="模型目录分组"
              >
                <p className="caption model-browser-sidebar-label">模型厂商</p>
                {catalogGroups.map(([group, models]) => (
                  <Button
                    key={group}
                    variant="ghost"
                    shape="rounded"
                    aria-pressed={group === currentGroup[0]}
                    onClick={() => setCatalogGroup(group)}
                  >
                    <span className="model-group-brand">
                      <ModelBrandIcon group={group} />
                      <span>{group}</span>
                    </span>
                    <span className="caption model-group-count">{number(models.length)}</span>
                  </Button>
                ))}
              </nav>
              <div
                key={currentGroup[0]}
                className="catalog-families"
                role="region"
                aria-label={`${currentGroup[0]} 模型列表`}
                tabIndex={0}
              >
                {currentGroup[1].map(({ key, ...family }) => (
                  <CatalogFamily
                    key={`${currentGroup[0]}:${key}`}
                    {...family}
                    brand={currentGroup[0]}
                    providerNames={providerNames}
                    onEdit={setModelEditor}
                  />
                ))}
              </div>
            </div>
          ) : terms.length && data?.models.length ? (
            <EmptyState
              title="没有匹配的模型"
              description="试试其他模型名称、ID 或供应商。"
              action={<Button onClick={() => setCatalogQuery("")}>清空搜索</Button>}
            />
          ) : (
            !resource.error && (
              <EmptyState
                title="还没有配置模型"
                description={
                  data?.providers.length
                    ? "为已有连接添加模型，然后在 Agent 配置中使用。"
                    : "先添加供应商连接，再添加模型。"
                }
              />
            )
          )}
        </Section>
      </div>
      {providerEditor && (
        <ProviderEditor
          key={providerEditor === "new" ? "new" : providerEditor.id}
          api={api}
          provider={providerEditor === "new" ? null : providerEditor}
          savedModels={
            providerEditor === "new"
              ? []
              : (data?.models.filter((model) => model.connectionId === providerEditor.id) ?? [])
          }
          onClose={() => setProviderEditor(null)}
          onSaved={(provider) => {
            setProviderEditor(null);
            setActiveProvider(provider.id);
            setNotice(`供应商「${provider.name}」已保存。`);
            resource.refresh();
          }}
        />
      )}
      {toast && (
        <div className="provider-toast">
          <Alert tone={toast.error ? "danger" : "success"} title={toast.message} />
        </div>
      )}
      {modelEditor && data && (
        <ModelEditor
          key={modelEditor === "new" ? "new" : modelEditor.id}
          api={api}
          model={modelEditor === "new" ? null : modelEditor}
          providers={data.providers}
          onClose={() => setModelEditor(null)}
          onSaved={() => {
            setModelEditor(null);
            setNotice("模型配置已保存，可在 Agent 配置中选择。");
            resource.refresh();
          }}
        />
      )}
    </>
  );
}

function ProviderRow({
  provider,
  models,
  api,
  onEdit,
  refresh,
  onDeleted,
  notify,
}: {
  provider: ProviderView;
  models: ModelView[];
  api: ApiClient;
  onEdit(): void;
  refresh(): void;
  onDeleted(): void;
  notify(value: { message: string; error?: boolean }): void;
}) {
  const toggle = useAction();
  const test = useAction();
  const checkKey = useAction();
  const remove = useAction();
  const sync = useAction();
  const [deleteSnapshot, setDeleteSnapshot] = useState<{
    revision: number;
    modelCount: number;
  } | null>(null);
  const [routing, setRouting] = useState(false);
  const [testModelId, setTestModelId] = useState("");
  const [keyCheckRevision, setKeyCheckRevision] = useState<number>();
  const [catalogWarning, setCatalogWarning] = useState<string | null>(null);
  const testModel = models.find((model) => model.id === testModelId) ?? models[0];
  const busy = toggle.pending || test.pending || sync.pending || checkKey.pending;
  const providerType = providerTypes[provider.adapter];
  const toggleLabel = provider.enabled ? "禁用" : "启用";
  const [result, setResult] = useState<{
    ok: boolean;
    latencyMs: number;
    message: string;
    revision: number;
  } | null>(null);
  const currentResult = result?.revision === provider.revision ? result : null;
  const runRefreshModels = () => {
    void sync.execute(async () => {
      setCatalogWarning(null);
      const result = await api.refreshProviderModels(provider.id, provider.revision);
      const updated = result.updated ?? 0;
      if (result.catalogWarning) setCatalogWarning(result.catalogWarning);
      const changeSummary =
        result.added && updated
          ? `模型已更新，新增 ${number(result.added)} 个，补全 ${number(updated)} 个模型规格。`
          : result.added
            ? `模型已更新，新增 ${number(result.added)} 个模型。`
            : updated
              ? `已补全 ${number(updated)} 个现有模型的上下文窗口与能力规格。`
              : "模型列表无变化。";
      notify({
        message: result.catalogWarning
          ? `${changeSummary} ${result.catalogWarning}`
          : changeSummary,
        ...(result.catalogAvailable === false ? { error: true } : {}),
      });
      refresh();
    }, "");
  };
  return (
    <article className="provider-row">
      <div className="provider-summary">
        <div className="provider-identity">
          <ProviderIcon adapter={provider.adapter} size={20} />
          <div className="word-wrap">
            <div className="inline-heading">
              <h3>{provider.name}</h3>
              <Badge tone={provider.enabled ? "success" : "neutral"}>
                {provider.enabled ? "已启用" : "已禁用"}
              </Badge>
            </div>
            <p className="caption">
              <span>{providerType.label}</span>
              <span aria-hidden="true">·</span>
              <LockKeyhole size={12} strokeWidth={1.75} aria-hidden="true" />
              <span>{provider.hasCredential ? "密钥已保存" : "不使用密钥"}</span>
              <span aria-hidden="true">·</span>
              <span>{number(models.length)} 个模型</span>
            </p>
            {provider.baseUrl && <p className="caption word-wrap">{provider.baseUrl}</p>}
          </div>
        </div>
        <div className="provider-actions">
          {isOpenRouterConnection(provider) && (
            <Button
              disabled={busy || !models.length}
              title={models.length ? "按模型选择允许的上游" : "请先添加模型"}
              onClick={() => setRouting(true)}
            >
              上游与缓存
              {provider.openRouter?.modelRoutes.length
                ? ` · ${provider.openRouter.modelRoutes.length}`
                : ""}
            </Button>
          )}
          <Button onClick={onEdit} disabled={busy}>
            <Pencil size={16} strokeWidth={1.75} aria-hidden="true" />
            编辑
          </Button>
          {provider.hasCredential && provider.adapter !== "mock" && (
            <Button
              loading={checkKey.pending}
              disabled={busy}
              onClick={() => {
                setKeyCheckRevision(provider.revision);
                void checkKey.execute(
                  () => api.checkProviderKey(provider.id),
                  "密钥校验通过（未调用模型）。",
                );
              }}
            >
              <LockKeyhole size={16} strokeWidth={1.75} aria-hidden="true" />
              检查密钥
            </Button>
          )}
          <Button loading={sync.pending} disabled={busy} onClick={runRefreshModels}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            更新模型
          </Button>
          <Button
            aria-label={`${toggleLabel}供应商 ${provider.name}`}
            loading={toggle.pending}
            disabled={busy}
            onClick={() => {
              void toggle
                .execute(
                  () =>
                    api.patchProvider(provider.id, {
                      revision: provider.revision,
                      enabled: !provider.enabled,
                    }),
                  provider.enabled
                    ? "已禁用，后续 Agent 调用将跳过此连接。"
                    : "已启用，不代表已通过在线测试。",
                )
                .then((result) => {
                  if (result.ok) refresh();
                });
            }}
          >
            {toggleLabel}
          </Button>
          {provider.id !== "mock" && (
            <Button
              variant="ghost"
              aria-label={`删除供应商 ${provider.name}`}
              disabled={busy}
              onClick={() => {
                remove.reset();
                setDeleteSnapshot({ revision: provider.revision, modelCount: models.length });
              }}
            >
              <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
              删除
            </Button>
          )}
        </div>
      </div>
      {keyCheckRevision === provider.revision && (checkKey.error || checkKey.success) && (
        <div className="provider-test">
          <ActionFeedback error={checkKey.error} success={checkKey.success} />
        </div>
      )}
      {sync.error && (
        <div className="provider-test">
          <ActionFeedback error={sync.error} success={null} />
        </div>
      )}
      {catalogWarning && (
        <div className="provider-test">
          <Alert
            tone="warning"
            title="公共模型目录回退提醒"
            action={
              <Button loading={sync.pending} disabled={busy} onClick={runRefreshModels}>
                重试目录
              </Button>
            }
          >
            {catalogWarning}
          </Alert>
        </div>
      )}
      {(toggle.error || toggle.success) && (
        <div className="provider-test">
          <ActionFeedback error={toggle.error} success={toggle.success} />
        </div>
      )}
      {testModel && (
        <details className="provider-test">
          <summary>测试模型调用</summary>
          <p className="caption">
            会向此供应商发送一个简短请求，真实供应商可能计费。禁用连接仍可手动测试。
          </p>
          <form
            className="test-form"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              setResult(null);
              void test
                .execute(() => api.testProvider(provider.id, testModel.remoteModelId), "")
                .then((outcome) => {
                  if (outcome.ok) setResult({ ...outcome.value, revision: provider.revision });
                });
            }}
          >
            <ModelSelect
              label="测试模型"
              models={models}
              providers={[provider]}
              mode="provider-test"
              value={testModel.id}
              disabled={busy}
              onValueChange={(value) => {
                setTestModelId(value);
                setResult(null);
                test.reset();
              }}
            />
            <Button type="submit" loading={test.pending} disabled={busy}>
              {test.pending ? "正在测试调用" : "测试调用"}
            </Button>
          </form>
          <ActionFeedback error={test.error} success={null} />
          {currentResult && (
            <Alert
              tone={currentResult.ok ? "success" : "danger"}
              title={
                currentResult.ok
                  ? `调用成功 · ${formatDuration(currentResult.latencyMs)}`
                  : "调用未通过"
              }
            >
              {currentResult.message}
            </Alert>
          )}
        </details>
      )}
      {routing && testModel && (
        <OpenRouterRouting
          api={api}
          provider={provider}
          models={models}
          initialModel={testModel}
          close={() => setRouting(false)}
          saved={() => {
            setRouting(false);
            refresh();
            notify({ message: "已保存上游与缓存设置。" });
          }}
        />
      )}
      {deleteSnapshot && (
        <Dialog
          open
          title="删除供应商"
          description={`将删除「${provider.name}」的连接、密钥和 ${number(deleteSnapshot.modelCount)} 个模型配置。此操作无法撤销，历史执行记录会保留。`}
          busy={remove.pending}
          onClose={() => setDeleteSnapshot(null)}
        >
          <p className="caption">
            如果只想暂停使用，请选择「禁用」。已绑定到 Agent 的连接不能删除。
          </p>
          <ActionFeedback error={remove.error} success={null} />
          <div className="form-actions">
            <Button
              data-dialog-initial-focus
              disabled={remove.pending}
              onClick={() => setDeleteSnapshot(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              loading={remove.pending}
              onClick={() => {
                void remove
                  .execute(() => api.deleteProvider(provider.id, deleteSnapshot), "")
                  .then((outcome) => {
                    if (outcome.ok) {
                      setDeleteSnapshot(null);
                      onDeleted();
                    } else {
                      refresh();
                    }
                  });
              }}
            >
              确认删除
            </Button>
          </div>
        </Dialog>
      )}
    </article>
  );
}
