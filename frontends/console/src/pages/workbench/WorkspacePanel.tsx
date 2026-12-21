import { useCallback, useState } from "react";
import { createPortal } from "react-dom";
import { FolderOpen, Maximize2, Minimize2, Settings2, X } from "lucide-react";
import type { ApiClient } from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Dialog } from "../../components/ui/Dialog.js";
import { useResource } from "../../hooks/useResource.js";
import { SandboxWorkspace } from "../SandboxWorkspace.js";

type Props = {
  conversationKey: string | undefined;
  api: ApiClient;
  open: boolean;
  compact: boolean;
  wide: boolean;
  toggleWide(): void;
  close(): void;
};
export function WorkspacePanel({
  conversationKey,
  api,
  open,
  compact,
  wide,
  toggleWide,
  close,
}: Props) {
  const config = useResource(
    useCallback(
      async () => (await api.builtinMcps()).find((m) => m.id === "sandbox") ?? null,
      [api],
    ),
  );
  const sandbox = config.data;
  const mode = sandbox?.fields.some((f) => f.kind === "boolean" && f.key === "useDocker" && f.value)
    ? "docker"
    : "host";
  const subtitle = sandbox?.enabled
    ? mode === "docker"
      ? "Docker · /workspace"
      : "宿主机 · 工作目录"
    : "全局工作区";
  const content = sandbox?.enabled ? (
    <SandboxWorkspace
      conversationKey={conversationKey}
      inline
      active={open}
      key={sandbox.revision}
      api={api}
      mode={mode}
      revision={sandbox.revision}
      close={close}
    />
  ) : (
    <div className="sb-empty">
      <FolderOpen size={30} />
      <p>
        {config.loading
          ? "正在读取沙箱配置…"
          : (config.error ?? "启用沙箱后即可浏览文件和使用终端")}
      </p>
      {!config.loading && (
        <div className="row">
          <a href="#tools/sandbox">沙箱设置</a>
          <Button variant="ghost" onClick={config.refresh}>
            重新加载
          </Button>
        </div>
      )}
    </div>
  );
  // Keep the same explorer and PTY mounted across the desktop / dialog breakpoint.
  const [mount] = useState(() => document.createElement("div"));
  const attach = useCallback(
    (slot: HTMLDivElement | null) => {
      if (slot) {
        mount.style.display = "contents";
        slot.appendChild(mount);
      }
    },
    [mount],
  );
  const slot = <div style={{ display: "contents" }} ref={attach} />;
  const label = wide ? "还原工作区" : "最大化工作区";
  return (
    <>
      {createPortal(content, mount)}
      {compact ? (
        <Dialog
          open={open}
          wide="expanded"
          title="沙箱工作区"
          description={subtitle}
          onClose={close}
        >
          {slot}
        </Dialog>
      ) : (
        <section aria-label="沙箱工作区" className="surface workspace-panel" hidden={!open}>
          <div className="workspace-panel-head">
            <FolderOpen size={18} />
            <h2>沙箱工作区</h2>
            <span>{subtitle}</span>
            <a href="#tools/sandbox" aria-label="沙箱设置" title="沙箱设置">
              <Settings2 size={17} />
            </a>
            <Button variant="ghost" iconOnly aria-label={label} title={label} onClick={toggleWide}>
              {wide ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </Button>
            <Button variant="ghost" iconOnly aria-label="关闭工作区" onClick={close}>
              <X size={18} />
            </Button>
          </div>
          {slot}
        </section>
      )}
    </>
  );
}
