import { useState } from "react";
import type { PlatformUserAccountView, PlatformUserView } from "@agent-platform/api-contracts";
import { UserPlus } from "lucide-react";
import { ActionFeedback } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { Badge } from "../../components/ui/Feedback.js";
import { Checkbox, Input } from "../../components/ui/Fields.js";
import { number } from "../../lib/format.js";
import { roleLabels, roleTones } from "./identity-model.js";

export type MappingAccount = PlatformUserAccountView & {
  ownerUser: PlatformUserView;
  isConflict: boolean;
  matchingPrimary: PlatformUserView | null;
};

export function ResolveAccountMappingDialog({
  account,
  users,
  defaultConsolidate,
  busy,
  error,
  onClose,
  onKeepIndependent,
  onConfirm,
}: {
  account: MappingAccount;
  users: readonly PlatformUserView[];
  defaultConsolidate: boolean;
  busy: boolean;
  error: string | null;
  onClose(): void;
  onKeepIndependent(): void;
  onConfirm(target: PlatformUserView, consolidate: boolean): Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [targetId, setTargetId] = useState(account.matchingPrimary?.id ?? "");
  const [consolidate, setConsolidate] = useState(defaultConsolidate);
  const suggestedId = account.matchingPrimary?.id;
  const candidates = users.filter((user) => user.id !== account.platformUserId);
  const target = candidates.find((user) => user.id === targetId);
  const term = query.trim().toLowerCase();
  const visible = candidates
    .filter(
      (user) =>
        user.displayName.toLowerCase().includes(term) ||
        user.accounts.some((linked) =>
          [linked.nickname, linked.externalUserId, linked.platform].some((value) =>
            value.toLowerCase().includes(term),
          ),
        ),
    )
    .sort((a, b) => Number(b.id === suggestedId) - Number(a.id === suggestedId));
  const source = account.ownerUser;
  const hasMemories = source.activeMemoryCount + source.retiredMemoryCount > 0;
  const movesMemories = hasMemories && source.accounts.length === 1;
  const canConsolidate = movesMemories && Boolean(target && target.activeMemoryCount > 0);

  return (
    <Dialog
      open
      wide
      busy={busy}
      onClose={onClose}
      title={account.isConflict ? "处理账号冲突" : "合并外部账号"}
      description="请选择同一个人对应的平台身份。合并成功后可以撤回。"
    >
      <div className="compact-stack mapping-dialog-content">
        <div className="mapping-bound-chip">
          <div className="compact-stack mapping-dialog-summary">
            <span className="caption">来源账号 · 当前身份「{source.displayName}」</span>
            <strong className="word-wrap">{account.nickname}</strong>
            <span className="caption word-wrap">
              {account.platform} · {account.externalUserId}
            </span>
          </div>
          <Badge tone={roleTones[source.role]}>{roleLabels[source.role]}</Badge>
        </div>

        <Input
          data-dialog-initial-focus
          type="search"
          label="搜索目标身份"
          placeholder="用户名、平台或账号"
          value={query}
          disabled={busy}
          onChange={(event) => setQuery(event.target.value)}
        />
        <fieldset className="mapping-targets" disabled={busy}>
          <legend className="sr-only">目标平台身份</legend>
          <div className="mapping-target-list">
            {visible.length === 0 && (
              <p className="caption">
                {candidates.length > 0 ? "没有匹配的目标身份。" : "暂无其他平台身份可合并。"}
              </p>
            )}
            {visible.map((user) => (
              <label className="mapping-target" key={user.id}>
                <input
                  type="radio"
                  name="mapping-target"
                  checked={targetId === user.id}
                  onChange={() => setTargetId(user.id)}
                />
                <span className="mapping-user-identity">
                  <strong className="word-wrap">{user.displayName}</strong>
                  <Badge tone={roleTones[user.role]}>{roleLabels[user.role]}</Badge>
                  {user.id === suggestedId && <Badge>同名建议</Badge>}
                </span>
                <span className="mapping-target-counts caption numeric">
                  账号 {number(user.accounts.length)} · 活跃记忆 {number(user.activeMemoryCount)}
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {target && (
          <div className="mapping-bound-chip" role="status">
            <div className="compact-stack mapping-dialog-summary">
              <strong className="word-wrap">目标：{target.displayName}</strong>
              {target.role !== source.role && (
                <span className="caption">
                  账号权限将从{roleLabels[source.role]}变为{roleLabels[target.role]}。
                </span>
              )}
              <span className="caption">
                {movesMemories
                  ? `将迁移 ${number(source.activeMemoryCount)} 条活跃记忆和 ${number(source.retiredMemoryCount)} 条退役记忆。`
                  : hasMemories
                    ? "来源身份仍有其他账号，现有记忆会留在原身份。"
                    : "来源身份没有记忆需要迁移。"}
              </span>
            </div>
          </div>
        )}
        {canConsolidate && (
          <Checkbox
            label="合并后用记忆模型归并重复条目"
            checked={consolidate}
            disabled={busy}
            onChange={(event) => setConsolidate(event.target.checked)}
          />
        )}
        <ActionFeedback error={error} success={null} />
        <div className="form-actions mapping-dialog-actions">
          {account.isConflict && (
            <Button
              variant="ghost"
              className="mapping-independent"
              disabled={busy}
              onClick={onKeepIndependent}
            >
              <UserPlus size={14} strokeWidth={1.75} aria-hidden="true" />
              保留为独立身份
            </Button>
          )}
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={!target}
            loading={busy}
            onClick={() => target && void onConfirm(target, canConsolidate && consolidate)}
          >
            确认合并
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
