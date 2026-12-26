import { useCallback, useState } from "react";
import type { ApiClient, ExtensionPack, ExtensionPackState } from "@agent-platform/api-contracts";
import { Activity, Download, RefreshCw, RotateCcw, Settings2, Upload } from "lucide-react";
import { ActionFeedback } from "./Layout.js";
import { Button } from "./ui/Button.js";
import { Dialog } from "./ui/Dialog.js";
import { Badge } from "./ui/Feedback.js";
import { Checkbox, Input } from "./ui/Fields.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";

const sourceLabels = {
  bundled: "内置",
  pack: "扩展包",
  local: "本地覆盖",
} as const;

const stateLabels: Record<ExtensionPackState, string> = {
  idle: "就绪",
  checking: "检查更新中",
  update_available: "发现新版本",
  downloading: "下载中",
  verifying: "验签校验中",
  ready_to_apply: "待应用替换",
  applying: "热重载应用中",
  health_checking: "健康检查中",
  healthy: "健康生效",
  rolled_back: "已回滚",
  failed: "失败",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : "MiB";
  return `${(bytes / (unit === "KiB" ? 1024 : 1024 ** 2)).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${unit}`;
}

export function ExtensionUpdateBar({
  api,
  pack,
  title,
  onApplied,
}: {
  api: ApiClient;
  pack: ExtensionPack;
  title: string;
  onApplied?: () => void;
}) {
  const overview = useResource(
    useCallback(() => api.extensionsStatus(), [api]),
    undefined,
    { scope: api, key: `extensions:${pack}` },
  );
  const action = useAction();
  const settingsAction = useAction();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [repoDraft, setRepoDraft] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [autoCheckDraft, setAutoCheckDraft] = useState(false);

  const data = overview.data;
  const status = data?.packs[pack];
  const busy =
    action.pending ||
    status?.state === "checking" ||
    status?.state === "downloading" ||
    status?.state === "verifying" ||
    status?.state === "applying" ||
    status?.state === "health_checking";

  const openSettings = () => {
    if (!data) return;
    setRepoDraft(data.settings.repository);
    setKeyDraft(data.settings.publicKey ?? "");
    setAutoCheckDraft(data.settings.autoCheck);
    settingsAction.reset();
    setSettingsOpen(true);
  };

  const handleSaveSettings = async () => {
    if (!data) return;
    const res = await settingsAction.execute(
      () =>
        api.patchExtensionsSettings({
          revision: data.settings.revision,
          repository: repoDraft.trim(),
          publicKey: keyDraft.trim() || null,
          autoCheck: autoCheckDraft,
        }),
      "已保存扩展仓库配置。",
    );
    if (res.ok) {
      setSettingsOpen(false);
      overview.refresh();
    }
  };

  const runPackAction = async (kind: "check" | "download" | "apply" | "rollback" | "health") => {
    const fn =
      kind === "check"
        ? () => api.checkExtension(pack)
        : kind === "download"
          ? () => api.downloadExtension(pack)
          : kind === "apply"
            ? () => api.applyExtension(pack)
            : kind === "health"
              ? () => api.checkExtensionHealth(pack)
              : () => api.rollbackExtension(pack);
    const messages = {
      check: `已完成 ${title} 更新检查。`,
      download: `已下载并验签 ${title} 新版本，可预览后点击「应用」生效。`,
      apply: `${title} 已替换生效并完成健康检查。`,
      health: `已完成 ${title} 健康检查。`,
      rollback: `${title} 已回滚至上一版本。`,
    };
    const res = await action.execute(fn, messages[kind]);
    overview.refresh();
    if (res.ok && (kind === "apply" || kind === "rollback")) {
      onApplied?.();
    }
  };

  const badgeTone =
    status?.state === "failed"
      ? "danger"
      : status?.state === "healthy" || status?.state === "rolled_back"
        ? "success"
        : status?.state === "ready_to_apply" ||
            status?.state === "update_available" ||
            status?.updateAvailable
          ? "warning"
          : "neutral";

  const progressPct =
    status?.downloadTotalBytes && status.downloadTotalBytes > 0
      ? Math.min(100, Math.round((status.downloadReceivedBytes / status.downloadTotalBytes) * 100))
      : null;

  return (
    <div className="ext-update-bar">
      <div className="ext-update-row">
        <div className="ext-update-meta">
          <div className="skill-item-title">
            <strong>{title}</strong>
            {status && (
              <>
                <Badge tone={status.currentSource === "bundled" ? "neutral" : "success"}>
                  {sourceLabels[status.currentSource]}
                  {status.currentVersion ? ` ${status.currentVersion}` : ""}
                </Badge>
                <Badge tone={badgeTone}>
                  {status.stagedVersion
                    ? `待应用 ${status.stagedVersion}`
                    : status.updateAvailable && status.latestVersion
                      ? `可更新 ${status.latestVersion}`
                      : stateLabels[status.state]}
                </Badge>
                {status.actionVersion && (
                  <span className="data-tag numeric">{status.actionVersion}</span>
                )}
              </>
            )}
          </div>
          <span className="caption numeric">
            {status
              ? `${status.summary}${status.repository ? ` · 仓库 ${status.repository}` : " · 未配置扩展仓库"}${status.checkedAt ? ` · 上次检查 ${new Date(status.checkedAt).toLocaleString("zh-CN")}` : ""}`
              : overview.loading
                ? "正在读取扩展状态…"
                : "扩展状态暂不可用"}
          </span>
          {status?.latestVersion && status.updateAvailable && !status.stagedVersion && (
            <span className="caption numeric">
              下载预览：{status.latestVersion}
              {status.latestArchiveSize !== null
                ? ` · 约 ${formatBytes(status.latestArchiveSize)}`
                : ""}
              {status.latestBuiltAt
                ? ` · 发布于 ${new Date(status.latestBuiltAt).toLocaleString("zh-CN")}`
                : ""}
            </span>
          )}
          {status?.stagedSummary && <span className="caption">{status.stagedSummary}</span>}
          {status?.healthMessage && <span className="caption numeric">{status.healthMessage}</span>}
          {status?.error && (
            <span className="caption">
              {status.failedStage ? `[${status.failedStage}] ` : ""}
              {status.error}
            </span>
          )}
        </div>

        <div className="ext-update-actions">
          <Button variant="ghost" disabled={!data || busy} onClick={openSettings}>
            <Settings2 size={14} strokeWidth={1.75} aria-hidden="true" />
            源仓库
          </Button>
          <Button disabled={busy} onClick={() => void runPackAction("health")}>
            <Activity size={14} strokeWidth={1.75} aria-hidden="true" />
            健康检查
          </Button>
          <Button
            disabled={!status?.repository || busy}
            loading={status?.state === "checking"}
            onClick={() => void runPackAction("check")}
          >
            <RefreshCw size={14} strokeWidth={1.75} aria-hidden="true" />
            检查更新
          </Button>
          {status?.latestVersion && status.updateAvailable && !status.stagedVersion && (
            <Button
              variant="primary"
              disabled={busy}
              loading={status.state === "downloading" || status.state === "verifying"}
              onClick={() => void runPackAction("download")}
            >
              <Download size={14} strokeWidth={1.75} aria-hidden="true" />
              下载 {status.latestVersion}
            </Button>
          )}
          {status?.stagedVersion && (
            <Button
              variant="primary"
              disabled={busy}
              loading={status.state === "applying" || status.state === "health_checking"}
              onClick={() => void runPackAction("apply")}
            >
              <Upload size={14} strokeWidth={1.75} aria-hidden="true" />
              应用 {status.stagedVersion}
            </Button>
          )}
          {status?.currentVersion && (
            <Button variant="danger" disabled={busy} onClick={() => void runPackAction("rollback")}>
              <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
              回滚{status.previousVersion ? ` (${status.previousVersion})` : "至内置"}
            </Button>
          )}
        </div>
      </div>

      {(status?.state === "downloading" || status?.state === "verifying") && (
        <div className="data-progress-track">
          <div
            className={`data-progress-fill ${progressPct === null ? "data-progress-fill--indeterminate" : ""}`}
            style={progressPct !== null ? { width: `${progressPct}%` } : undefined}
          />
        </div>
      )}

      <ActionFeedback error={action.error || overview.error} success={action.success} />

      <Dialog
        open={settingsOpen}
        title="扩展更新仓库设置"
        description="Skills（skills-v*）与 MCP 目录（mcp-v*）共用同一扩展仓库，各自独立检查、下载、健康检查与应用。"
        onClose={() => setSettingsOpen(false)}
      >
        <div className="compact-stack">
          <Input
            label="扩展仓库（owner/repo）"
            value={repoDraft}
            onChange={(e) => setRepoDraft(e.target.value)}
            placeholder="默认 PVPGOOD/agent-platform-extensions"
          />
          <Input
            label="Ed25519 公钥（可选，SPKI DER Base64）"
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
            placeholder="留空则仅校验 SHA-256"
          />
          <Checkbox
            label="开启后台静默自动更新（空闲时自动验签应用，异常自动回滚）"
            checked={autoCheckDraft}
            onChange={(e) => setAutoCheckDraft(e.target.checked)}
          />
          <ActionFeedback error={settingsAction.error} success={settingsAction.success} />
          <div className="form-actions">
            <Button data-dialog-initial-focus onClick={() => setSettingsOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={settingsAction.pending}
              onClick={() => void handleSaveSettings()}
            >
              保存
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
