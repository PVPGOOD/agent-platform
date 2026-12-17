import { useState } from "react";
import type { ApiClient, PlatformGroupView, PlatformUserView } from "@agent-platform/api-contracts";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Checkbox, Input, Textarea } from "../../components/ui/Fields.js";
import { Select } from "../../components/ui/Select.js";
import { useAction } from "../../hooks/useAction.js";
import { number } from "../../lib/format.js";
import { roleLabels } from "./identity-model.js";

export type PendingMergeConfirmation = {
  accountId: string;
  sourceLabel: string;
  sourceActiveMemories: number;
  sourceRetiredMemories: number;
  targetUser: PlatformUserView;
};

export function GroupEditorDialog({
  api,
  group,
  onClose,
  onSaved,
}: {
  api: ApiClient;
  group: PlatformGroupView;
  onClose(): void;
  onSaved(msg: string): void;
}) {
  const [name, setName] = useState(group.name);
  const [notes, setNotes] = useState(group.notes);
  const [updateNotices, setUpdateNotices] = useState(group.updateNotices);
  const action = useAction();

  return (
    <Dialog
      open
      busy={action.pending}
      onClose={onClose}
      title={`编辑群聊「${group.name}」`}
      description="修改群名后将锁定自定义别名，后续连接器上报同名事件不会覆盖。"
    >
      <form
        className="compact-stack"
        onSubmit={async (e) => {
          e.preventDefault();
          const res = await action.execute(
            () =>
              api.updateGroup(group.conversationKey, {
                revision: group.revision,
                name,
                notes,
                ...(group.kind === "group" ? { updateNotices } : {}),
              }),
            "群信息已保存",
          );
          if (res.ok) onSaved(`已更新群「${name}」`);
        }}
      >
        <Input
          label="平台群名称"
          data-dialog-initial-focus
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          maxLength={120}
        />
        {group.kind === "group" && (
          <Checkbox
            label="订阅平台更新通知（自动更新前预告离线、恢复后上线报到）"
            checked={updateNotices}
            onChange={(e) => setUpdateNotices(e.target.checked)}
          />
        )}
        <Textarea
          label="备注（可选）"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={500}
        />
        <ActionFeedback error={action.error} success={null} />
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose} disabled={action.pending}>
            取消
          </Button>
          <Button type="submit" variant="primary" loading={action.pending} disabled={!name.trim()}>
            保存
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function AssignAccountToUserDialog({
  account,
  users,
  defaultConsolidate,
  onClose,
  onSelectTarget,
}: {
  api: ApiClient;
  account: { accountId: string; label: string; currentUserId: string | null };
  users: readonly PlatformUserView[];
  defaultConsolidate: boolean;
  onClose(): void;
  onSelectTarget(targetUser: PlatformUserView, consolidate: boolean): void;
}) {
  const candidates = users.filter((u) => u.id !== account.currentUserId);
  const options = candidates.map((u) => ({
    value: u.id,
    label: `${u.displayName}（${roleLabels[u.role]} · ${u.accounts.length} 个账号 · 记忆 ${u.activeMemoryCount}）`,
  }));
  const [targetUserId, setTargetUserId] = useState(options[0]?.value ?? "");
  const [consolidate, setConsolidate] = useState(defaultConsolidate);

  return (
    <Dialog
      open
      onClose={onClose}
      title={`合并账号「${account.label}」`}
      description="选择目标平台身份；含记忆时将进入二次确认并支持撤回。"
    >
      <form
        className="compact-stack"
        onSubmit={(e) => {
          e.preventDefault();
          const target = candidates.find((u) => u.id === targetUserId);
          if (!target) return;
          onSelectTarget(target, consolidate);
        }}
      >
        {options.length === 0 ? (
          <p className="caption">暂无其他平台身份可合并，请先在「平台用户管理」新建用户。</p>
        ) : (
          <>
            <Select
              label="目标平台身份"
              value={targetUserId}
              onValueChange={setTargetUserId}
              options={options}
            />
            <Checkbox
              label="合并后自动调用 LLM 按时间权重归并记忆"
              checked={consolidate}
              onChange={(e) => setConsolidate(e.target.checked)}
            />
          </>
        )}
        <div className="form-actions">
          <Button variant="secondary" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" disabled={!targetUserId}>
            下一步
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConfirmMergeDialog({
  pending,
  defaultConsolidate,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  pending: PendingMergeConfirmation;
  defaultConsolidate: boolean;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onConfirm(consolidate: boolean): Promise<void>;
}) {
  const [consolidate, setConsolidate] = useState(defaultConsolidate);
  const targetTotal = pending.targetUser.activeMemoryCount + pending.targetUser.retiredMemoryCount;
  return (
    <Dialog
      open
      busy={busy}
      onClose={onClose}
      title={`确认合并到平台身份「${pending.targetUser.displayName}」？`}
      description="该操作会迁移关联记忆；系统将自动保存完整快照，合并后如发现记忆归并异常可随时一键撤回。"
    >
      <div className="compact-stack">
        <div className="mapping-bound-chip">
          <div className="compact-stack">
            <span className="caption">待合并来源账号</span>
            <strong className="word-wrap">{pending.sourceLabel}</strong>
            <span className="caption numeric">
              活跃记忆 {number(pending.sourceActiveMemories)} 条
              {pending.sourceRetiredMemories > 0
                ? ` · 退役 ${number(pending.sourceRetiredMemories)} 条`
                : ""}
            </span>
          </div>
        </div>
        <div className="mapping-bound-chip">
          <div className="compact-stack">
            <span className="caption">目标唯一平台身份</span>
            <strong className="word-wrap">{pending.targetUser.displayName}</strong>
            <span className="caption numeric">
              当前活跃记忆 {number(pending.targetUser.activeMemoryCount)} 条
              {pending.targetUser.retiredMemoryCount > 0
                ? ` · 退役 ${number(pending.targetUser.retiredMemoryCount)} 条`
                : ""}
            </span>
          </div>
        </div>
        {targetTotal > 0 && (
          <Checkbox
            label="合并后调用 LLM 按时间权重归并冲突记忆（不勾选则仅原样迁移，稍后也可手动整理）"
            checked={consolidate}
            onChange={(e) => setConsolidate(e.target.checked)}
          />
        )}
        <ActionFeedback error={error} success={null} />
        <div className="form-actions">
          <Button data-dialog-initial-focus variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void onConfirm(targetTotal > 0 ? consolidate : false)}
          >
            确认合并
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
