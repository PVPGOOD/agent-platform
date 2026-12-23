import { useCallback, useState } from "react";
import type {
  ApiClient,
  BuildInfo as Build,
  UpdateAction,
  UpdateStatus,
} from "@agent-platform/api-contracts";
import { BuildInfo } from "../../components/BuildInfo.js";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { ActionFeedback, Section } from "../../components/Layout.js";
import { useResource } from "../../hooks/useResource.js";
import { useAction } from "../../hooks/useAction.js";

const updateLabels: Record<UpdateStatus["state"], string> = {
  unmanaged: "当前为非托管运行",
  ready: "等待检查",
  checking: "正在检查",
  current: "未发现可用更新",
  downloading: "正在下载",
  waiting: "已下载，等待当前执行结束",
  installing: "正在更新",
  updated: "更新完成",
  retrying: "暂时无法核实发布或下载，将自动重试",
  rolled_back: "更新失败，已回滚",
  cancelled: "已取消本次更新",
  paused: "自动更新已暂停",
  reverted: "已回滚到上一构建",
  rollback_failed: "回滚失败，已恢复原构建和数据",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : "MiB";
  return `${(bytes / (unit === "KiB" ? 1024 : 1024 ** 2)).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${unit}`;
}

function formatEta(seconds: number): string {
  if (seconds < 60) return `约 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `约 ${minutes} 分 ${rest} 秒` : `约 ${minutes} 分钟`;
}

export function PlatformUpdates({
  api,
  serverBuild,
}: {
  api: ApiClient;
  serverBuild: Build | undefined;
}) {
  const status = useResource(
    useCallback(() => api.updateStatus(), [api]),
    500,
  );
  const groupsRes = useResource(useCallback(() => api.groups("group"), [api]));
  const [draftIds, setDraftIds] = useState<string[] | null>(null);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const action = useAction();
  const groupAction = useAction();
  const info = status.data;
  const unmanaged = info?.state === "unmanaged";
  const busy = ["checking", "downloading", "waiting", "installing"].includes(info?.state ?? "");
  const progress = info?.progress;
  const percentage = progress?.totalBytes
    ? Math.min(100, Math.floor((progress.receivedBytes / progress.totalBytes) * 100))
    : null;
  const execute = async (type: UpdateAction | "check") => {
    const messages = {
      check: "已请求检查更新",
      cancel: "已请求取消本次更新",
      pause: "已请求暂停更新",
      resume: "已请求恢复更新",
      rollback: "已请求回滚，空闲后重启服务",
    };
    const result = await action.execute(
      () => (type === "check" ? api.checkForUpdate() : api.controlUpdate(type)),
      messages[type],
    );
    status.refresh();
    if (result.ok && type === "rollback") setConfirmRollback(false);
  };
  const allGroups = groupsRes.data ?? [];
  const savedIds = allGroups.filter((g) => g.updateNotices).map((g) => g.conversationKey);
  const activeIds = draftIds ?? savedIds;
  const selectedKeys = new Set(activeIds);
  const savedKeys = new Set(savedIds);
  const groupsChanged =
    selectedKeys.size !== savedKeys.size || [...selectedKeys].some((key) => !savedKeys.has(key));
  const toggleGroup = (conversationKey: string) => {
    const next = selectedKeys.has(conversationKey)
      ? activeIds.filter((id) => id !== conversationKey)
      : [...activeIds, conversationKey];
    setDraftIds(next);
    groupAction.reset();
  };
  return (
    <div className="stack">
      <Section title="平台更新" description="发现新构建后会下载，并在平台空闲时安装。">
        <div className="surface-body compact-stack">
          <div className="update-summary">
            <div className="compact-stack">
              <h3>当前构建</h3>
              <BuildInfo server={serverBuild} detailed />
            </div>
            <div className="update-details">
              <h3>更新状态</h3>
              <strong role="status">
                {info?.operation === "rollback" && info.state === "waiting"
                  ? "等待当前执行结束后回滚"
                  : info?.operation === "rollback" && info.state === "installing"
                    ? "正在回滚"
                    : info
                      ? updateLabels[info.state]
                      : status.loading
                        ? "正在读取…"
                        : "无法读取"}
              </strong>
              {unmanaged && (
                <p className="caption">开发或直启模式下，需通过宿主机更新器管理发布版本。</p>
              )}
              {info?.targetVersion && (
                <p className="caption numeric">
                  目标：{info.targetVersion}
                  {info.targetBuild && (
                    <code title={info.targetBuild}> · {info.targetBuild.slice(0, 8)}</code>
                  )}
                </p>
              )}
              {info?.previousVersion && (
                <p className="caption numeric">
                  上一构建：{info.previousVersion}
                  {info.previousBuild && (
                    <code title={info.previousBuild}> · {info.previousBuild.slice(0, 8)}</code>
                  )}
                </p>
              )}
              {info?.checkedAt && (
                <p className="caption">上次检查：{new Date(info.checkedAt).toLocaleString()}</p>
              )}
              {info?.retryAt && info.state === "retrying" && (
                <p className="caption">预计重试：{new Date(info.retryAt).toLocaleTimeString()}</p>
              )}
            </div>
          </div>
          {progress && info?.state === "downloading" && (
            <div className="update-details">
              <progress
                className="update-progress"
                aria-label="更新下载进度"
                max={100}
                value={percentage ?? undefined}
              />
              <p className="caption numeric">
                已接收 {formatBytes(progress.receivedBytes)}
                {progress.totalBytes
                  ? ` / ${formatBytes(progress.totalBytes)} · ${percentage}%`
                  : " · 总量未知"}
                {typeof progress.bytesPerSec === "number" && progress.bytesPerSec > 0
                  ? ` · ${formatBytes(progress.bytesPerSec)}/s`
                  : ""}
                {typeof progress.etaSeconds === "number" && progress.etaSeconds > 0
                  ? ` · 剩余 ${formatEta(progress.etaSeconds)}`
                  : ""}
              </p>
            </div>
          )}
          <ActionFeedback
            error={(confirmRollback ? null : action.error) ?? status.error}
            success={action.success}
          />
          <div className="row wrap">
            {!info && status.error ? (
              <Button onClick={status.refresh}>重试读取</Button>
            ) : (
              <Button
                variant="primary"
                disabled={!info || unmanaged || busy || info.paused || action.pending}
                onClick={() => void execute("check")}
              >
                检查更新
              </Button>
            )}
            {info && (
              <Button
                variant="secondary"
                disabled={action.pending || !info.canPause}
                onClick={() => void execute(info.paused ? "resume" : "pause")}
              >
                {info.paused ? "恢复更新" : "暂停更新"}
              </Button>
            )}
            {info?.canCancel && (
              <Button
                variant="secondary"
                disabled={action.pending}
                onClick={() => void execute("cancel")}
              >
                {info.operation === "rollback"
                  ? "取消回滚"
                  : info.state === "downloading"
                    ? "取消下载"
                    : "取消本次更新"}
              </Button>
            )}
            {info && (
              <Button
                variant="secondary"
                disabled={!info.canRollback || action.pending}
                onClick={() => {
                  action.reset();
                  setConfirmRollback(true);
                }}
              >
                回滚上一构建
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={action.pending || busy}
              onClick={() => {
                action.reset();
                setConfirmRestart(true);
              }}
            >
              重新运行
            </Button>
          </div>
          {confirmRestart && (
            <Dialog
              open
              title="重新运行平台？"
              description="将短暂中断当前连接器与控制台连接，完成后自动恢复（托管模式由更新器重启；非托管模式需配合外部守护进程/热更新自动拉起）。"
              busy={action.pending}
              onClose={() => {
                action.reset();
                setConfirmRestart(false);
              }}
            >
              <ActionFeedback error={action.error} success={null} />
              <div className="form-actions">
                <Button
                  data-dialog-initial-focus
                  variant="secondary"
                  disabled={action.pending}
                  onClick={() => {
                    action.reset();
                    setConfirmRestart(false);
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="danger"
                  loading={action.pending}
                  onClick={() => {
                    void action
                      .execute(
                        () => api.restartPlatform(),
                        "已发送重新运行指令，服务将在数秒内恢复。",
                      )
                      .then((res) => {
                        if (res.ok) setConfirmRestart(false);
                      });
                  }}
                >
                  确认重新运行
                </Button>
              </div>
            </Dialog>
          )}
          {confirmRollback && (
            <Dialog
              open
              title="回滚到上一构建？"
              description={`将等待当前执行结束，再尝试启动 ${info?.previousVersion ?? "上一构建"}。服务会短暂离线，旧版若无法读取现有数据，会恢复当前构建。`}
              busy={action.pending}
              onClose={() => {
                action.reset();
                setConfirmRollback(false);
              }}
            >
              <ActionFeedback error={action.error} success={null} />
              <div className="form-actions">
                <Button
                  data-dialog-initial-focus
                  variant="secondary"
                  disabled={action.pending}
                  onClick={() => {
                    action.reset();
                    setConfirmRollback(false);
                  }}
                >
                  取消
                </Button>
                <Button
                  variant="danger"
                  disabled={!info?.canRollback}
                  loading={action.pending}
                  onClick={() => void execute("rollback")}
                >
                  确认回滚
                </Button>
              </div>
            </Dialog>
          )}
        </div>
      </Section>
      <Section title="更新通知群" description="选择更新前预告、恢复上线后通知的群聊。">
        <div className="surface-body compact-stack">
          {allGroups.length === 0 ? (
            <p className="caption">暂无可选群聊。群聊收到消息后会自动出现在这里。</p>
          ) : (
            <div className="update-notice-groups" role="group" aria-label="更新通知群列表">
              {allGroups.map((group) => (
                <label key={group.conversationKey} className="ui-checkbox">
                  <input
                    type="checkbox"
                    checked={selectedKeys.has(group.conversationKey)}
                    disabled={groupAction.pending}
                    onChange={() => toggleGroup(group.conversationKey)}
                  />
                  <span>{group.name}</span>
                </label>
              ))}
            </div>
          )}
          <ActionFeedback
            error={groupAction.error ?? groupsRes.error}
            success={groupAction.success}
          />
          <div>
            <Button
              variant="primary"
              disabled={!groupsChanged || groupsRes.loading}
              loading={groupAction.pending}
              onClick={() =>
                void groupAction.execute(async () => {
                  const saved = await api.setUpdateNoticeGroups(activeIds);
                  setDraftIds(saved);
                  groupsRes.refresh();
                }, "更新通知群已保存。")
              }
            >
              保存通知群
            </Button>
          </div>
        </div>
      </Section>
    </div>
  );
}
