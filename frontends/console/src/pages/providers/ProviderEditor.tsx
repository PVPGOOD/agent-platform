import { useRef, useState, type FormEvent } from "react";
import {
  chatEndpoint,
  providerCreateSchema,
  providerPatchSchema,
  providerProbeSchema,
  type ProviderModel,
  type ModelView,
  type ApiClient,
  type ProviderView,
} from "@agent-platform/api-contracts";
import { Dialog } from "../../components/ui/Dialog.js";
import { Button } from "../../components/ui/Button.js";
import { Alert } from "../../components/ui/Feedback.js";
import { Input, PasswordField, RadioGroup } from "../../components/ui/Fields.js";
import { ActionFeedback } from "../../components/Layout.js";
import { RevealSecretControl } from "../../components/RevealSecretControl.js";
import { useAction } from "../../hooks/useAction.js";
import { formatDuration } from "../../lib/format.js";
import { fieldErrors } from "../../lib/validation.js";
import { DiscoveredModels } from "./DiscoveredModels.js";
import { ProviderIcon, providerTypes } from "./provider-types.js";

const gatewayLabels = {
  cliproxyapi: "CLIProxyAPI",
  sub2api: "Sub2API",
  newapi: "New API",
  unknown: "未识别",
} as const;

export function ProviderEditor({
  api,
  provider,
  savedModels,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  provider: ProviderView | null;
  savedModels: ModelView[];
  onClose(): void;
  onSaved(provider: ProviderView): void;
}) {
  const [adapter, setAdapter] = useState<ProviderView["adapter"]>(
    provider?.adapter ?? "openai-compatible",
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [models, setModels] = useState<ProviderModel[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [savedSelection, setSavedSelection] = useState(
    () => new Set(savedModels.map((model) => model.id)),
  );
  const probe = useAction();
  const action = useAction();
  const busy = action.pending;
  const connectionVersion = useRef(0);
  const autoProbedVersion = useRef(-1);
  function invalidateDiscovery() {
    setModels(null);
    setSelected(new Set());
    probe.reset();
  }
  function connection(form: FormData) {
    const baseUrl = String(form.get("baseUrl") ?? "").trim();
    const apiKey = String(form.get("apiKey") ?? "");
    return { adapter, ...(baseUrl ? { baseUrl } : {}), ...(apiKey ? { apiKey } : {}) };
  }
  async function discover(form: HTMLFormElement | null, includeModels: boolean, automatic = false) {
    if (!form || busy || probe.pending) return;
    const version = connectionVersion.current;
    if (automatic && autoProbedVersion.current === version) return;
    const parsed = providerProbeSchema.safeParse({
      ...connection(new FormData(form)),
      includeModels,
    });
    if (!parsed.success) {
      if (!automatic) setErrors(fieldErrors(parsed.error.issues));
      return;
    }
    if (includeModels) autoProbedVersion.current = version;
    setErrors({});
    setProbeNotice(null);
    setCatalogWarning(null);
    const result = await probe.execute(() => api.probeProvider(parsed.data), "");
    if (connectionVersion.current !== version) {
      probe.reset();
      return;
    }
    if (!result.ok) return;
    const gateway = result.value.gateway;
    if (includeModels) {
      const list = result.value.models ?? [];
      setModels(list);
      setSelected(
        (old) =>
          new Set(
            list
              .filter((model) => old.has(model.remoteModelId))
              .map((model) => model.remoteModelId),
          ),
      );
      setCatalogWarning(result.value.catalogWarning ?? null);
    }
    setProbeNotice(
      (includeModels
        ? `已找到 ${result.value.models?.length ?? 0} 个模型，勾选后随连接一起保存。`
        : `${adapter === "mock" ? "本地 Mock 可用" : "密钥校验通过"} · ${formatDuration(result.value.latencyMs)}（未调用模型）`) +
        (gateway ? ` 网关：${gatewayLabels[gateway]}。` : ""),
    );
  }
  const [probeNotice, setProbeNotice] = useState<string | null>(null);
  const [catalogWarning, setCatalogWarning] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  function connectionChanged() {
    connectionVersion.current++;
    invalidateDiscovery();
    setProbeNotice(null);
    setCatalogWarning(null);
    setErrors({});
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || probe.pending) return;
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") ?? "").trim();
    const baseUrl = String(form.get("baseUrl") ?? "").trim();
    const apiKey = String(form.get("apiKey") ?? "");
    const raw = provider
      ? {
          revision: provider.revision,
          name,
          baseUrl: baseUrl || null,
          ...(apiKey ? { apiKey } : {}),
          ...(savedSelection.size !== savedModels.length && { modelIds: [...savedSelection] }),
        }
      : {
          name,
          ...connection(form),
          models: models?.filter((model) => selected.has(model.remoteModelId)),
        };
    const parsed = provider
      ? providerPatchSchema.safeParse(raw)
      : providerCreateSchema.safeParse(raw);
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error.issues));
      return;
    }
    setErrors({});
    const result = await action.execute(
      () =>
        provider
          ? api.patchProvider(provider.id, providerPatchSchema.parse(raw))
          : api.createProvider(providerCreateSchema.parse(raw)),
      "连接已保存。",
    );
    if (result.ok) onSaved(result.value);
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={provider ? "编辑供应商连接" : "添加供应商"}
      description="选择供应商接口。可先验证密钥，再选要加入目录的模型。"
      busy={busy}
      wide={(provider ? savedModels.length : models?.length) ? "expanded" : !provider}
    >
      <form ref={formRef} className="compact-stack" onSubmit={(event) => void submit(event)}>
        <div
          className={
            (provider ? savedModels.length : models?.length)
              ? "provider-editor-grid"
              : "compact-stack"
          }
        >
          <div className="compact-stack">
            <fieldset className="compact-stack" disabled={busy}>
              <Input
                label="连接名称"
                name="name"
                required
                maxLength={100}
                defaultValue={provider?.name ?? ""}
                placeholder={`例如：${providerTypes[adapter].label}`}
                error={errors.name}
              />
              {provider ? (
                <div className="compact-stack">
                  <p className="caption">接口类型</p>
                  <p>{providerTypes[adapter].label}</p>
                </div>
              ) : (
                <RadioGroup
                  label="接口类型"
                  name="adapter"
                  value={adapter}
                  onChange={(value) => {
                    setAdapter(value as ProviderView["adapter"]);
                    connectionChanged();
                  }}
                  options={Object.entries(providerTypes).map(([value, type]) => ({
                    value,
                    label: (
                      <span className="model-group-brand">
                        <ProviderIcon adapter={value as ProviderView["adapter"]} />
                        {type.label}
                      </span>
                    ),
                  }))}
                />
              )}
              <Input
                label="API 地址"
                name="baseUrl"
                type="url"
                defaultValue={provider?.baseUrl ?? ""}
                placeholder={
                  adapter === "openai-compatible"
                    ? "https://gateway.example/v1"
                    : adapter === "deepseek"
                      ? "https://api.deepseek.com"
                      : (chatEndpoint(adapter) ?? "留空使用官方地址")
                }
                required={adapter === "openai-compatible"}
                onChange={connectionChanged}
                description={
                  adapter === "openai-compatible"
                    ? "兼容接口使用 Chat Completions，请填写服务提供的基础地址。"
                    : adapter === "openrouter"
                      ? "留空使用 OpenRouter 官方地址。自动启用会话路由，仅为 Claude 和支持显式缓存的 Qwen 型号标记断点。"
                      : chatEndpoint(adapter)
                        ? "默认使用国际站。其他区域请填写与密钥对应的 API 地址。"
                        : `可留空使用官方地址 · ${providerTypes[adapter].protocol}`
                }
                error={errors.baseUrl}
              />
              <div
                onBlur={(event) => {
                  if (provider || adapter === "mock") return;
                  const target = event.relatedTarget;
                  if (
                    target instanceof Element &&
                    (event.currentTarget.contains(target) ||
                      target.closest("[data-provider-skip-auto], .ui-dialog-head button"))
                  )
                    return;
                  const form = event.currentTarget.closest("form");
                  if (!form || !String(new FormData(form).get("apiKey") ?? "").trim()) return;
                  void discover(form, true, true);
                }}
              >
                <PasswordField
                  label={provider ? "替换 API key" : "API key"}
                  name="apiKey"
                  autoComplete="off"
                  onChange={connectionChanged}
                  required={!provider && adapter !== "mock"}
                  description={
                    provider
                      ? "留空保留原密钥。"
                      : adapter === "mock"
                        ? "本地 Mock 不需要密钥，也不会调用外部模型。"
                        : "离开此输入框后会自动测试连接并拉取模型；保存前不写入配置。"
                  }
                  error={errors.apiKey}
                />
                {provider?.hasCredential && (
                  <RevealSecretControl load={() => api.revealProviderKey(provider.id)} />
                )}
              </div>
            </fieldset>
            {!provider && (
              <>
                <div className="discovery-actions">
                  <Button
                    disabled={busy || probe.pending}
                    data-provider-skip-auto
                    onClick={(event) => {
                      void discover(event.currentTarget.form, false);
                    }}
                  >
                    {adapter === "mock" ? "检查连接" : "检查密钥"}
                  </Button>
                  <Button
                    disabled={busy || probe.pending}
                    data-provider-skip-auto
                    onClick={(event) => {
                      void discover(event.currentTarget.form, true);
                    }}
                  >
                    拉取模型
                  </Button>
                  {probe.pending && (
                    <span className="caption" role="status">
                      正在验证连接…
                    </span>
                  )}
                </div>
                <ActionFeedback error={probe.error} success={probeNotice} />
                {catalogWarning && (
                  <Alert
                    tone="warning"
                    title="公共模型目录回退提醒"
                    action={
                      <Button
                        disabled={busy || probe.pending}
                        data-provider-skip-auto
                        onClick={() => {
                          void discover(formRef.current, true);
                        }}
                      >
                        重试目录
                      </Button>
                    }
                  >
                    {catalogWarning}
                  </Alert>
                )}
              </>
            )}
          </div>
          {!provider && models !== null && (
            <DiscoveredModels
              models={models}
              selected={selected}
              onChange={setSelected}
              disabled={busy}
            />
          )}
          {provider && (
            <div className="compact-stack">
              <DiscoveredModels
                models={savedModels}
                modelKey={(model) => model.id}
                selected={savedSelection}
                onChange={setSavedSelection}
                disabled={busy}
                editing
              />
              {savedSelection.size !== savedModels.length && (
                <p className="caption">
                  应用后将移除未勾选的 {savedModels.length - savedSelection.size}{" "}
                  个模型配置。仍绑定到 Agent 的模型不能移除。
                </p>
              )}
            </div>
          )}
        </div>
        {errors.models && <p role="alert">{errors.models}</p>}
        <ActionFeedback error={action.error} success={null} />
        <div className="form-actions">
          <Button onClick={onClose} disabled={busy} data-provider-skip-auto>
            取消编辑
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={action.pending}
            disabled={probe.pending}
            data-provider-skip-auto
          >
            {action.pending
              ? "正在保存连接"
              : selected.size
                ? `保存并导入 ${selected.size} 个模型`
                : provider
                  ? "应用更改"
                  : "保存连接"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
