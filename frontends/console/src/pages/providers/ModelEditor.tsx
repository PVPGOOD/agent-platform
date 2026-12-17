import { useState, type FormEvent } from "react";
import {
  modelCreateSchema,
  modelPatchSchema,
  type ApiClient,
  type ModelView,
  type ProviderView,
} from "@agent-platform/api-contracts";
import { Dialog } from "../../components/ui/Dialog.js";
import { Button } from "../../components/ui/Button.js";
import { Input } from "../../components/ui/Fields.js";
import { Select } from "../../components/ui/Select.js";
import { ActionFeedback } from "../../components/Layout.js";
import { useAction } from "../../hooks/useAction.js";
import { fieldErrors } from "../../lib/validation.js";

export function ModelEditor({
  api,
  model,
  providers,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  model: ModelView | null;
  providers: ProviderView[];
  onClose(): void;
  onSaved(): void;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const action = useAction();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const values = {
      name: String(form.get("name") ?? "").trim(),
      remoteModelId: String(form.get("remoteModelId") ?? "").trim(),
      contextWindow: Number(form.get("contextWindow")),
    };
    const raw = model
      ? { ...values, revision: model.revision }
      : { ...values, connectionId: String(form.get("connectionId")) };
    const parsed = model ? modelPatchSchema.safeParse(raw) : modelCreateSchema.safeParse(raw);
    if (!parsed.success) {
      setErrors(fieldErrors(parsed.error.issues));
      return;
    }
    setErrors({});
    const result = await action.execute(
      () =>
        model
          ? api.patchModel(model.id, modelPatchSchema.parse(raw))
          : api.createModel(modelCreateSchema.parse(raw)),
      "模型已保存。",
    );
    if (result.ok) onSaved();
  }
  return (
    <Dialog
      open
      onClose={onClose}
      title={model ? "编辑模型" : "添加模型"}
      description="平台名称用于识别，实际模型 ID 用于调用供应商。"
      busy={action.pending}
    >
      <form className="compact-stack" onSubmit={(event) => void submit(event)}>
        <fieldset className="compact-stack" disabled={action.pending}>
          <Input
            name="name"
            label="模型名称"
            defaultValue={model?.name ?? ""}
            required
            maxLength={100}
            placeholder="例如：主力对话模型"
            error={errors.name}
          />
          <Select
            name="connectionId"
            label="所属供应商"
            defaultValue={model?.connectionId ?? providers[0]?.id ?? ""}
            disabled={Boolean(model)}
            description={
              model
                ? "已有模型不能更换所属连接，请添加新的模型记录。"
                : "同一个供应商连接可以配置多个模型。"
            }
            options={providers.map((provider) => ({ value: provider.id, label: provider.name }))}
          />
          <Input
            name="remoteModelId"
            label="实际模型 ID"
            defaultValue={model?.remoteModelId ?? ""}
            required
            maxLength={200}
            placeholder="填写供应商提供的模型 ID"
            error={errors.remoteModelId}
          />
          <Input
            name="contextWindow"
            label="上下文窗口"
            type="number"
            defaultValue={model?.contextWindow ?? 256000}
            min={1}
            max={10000000}
            required
            description="仅保存模型元数据，当前版本尚未根据该值自动裁剪输入。"
            error={errors.contextWindow}
          />
        </fieldset>
        <ActionFeedback error={action.error} success={null} />
        <div className="form-actions">
          <Button onClick={onClose} disabled={action.pending}>
            取消编辑
          </Button>
          <Button type="submit" variant="primary" loading={action.pending}>
            {action.pending ? "正在保存模型" : "保存模型"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
