import { DockPanels } from "./workbench/PanelLayout.js";
import { panels } from "./workbench/docking.js";
import { createPortal } from "react-dom";
import { PanelLeftClose, PanelLeftOpen, Activity, FolderOpen } from "lucide-react";
import { WorkspacePanel } from "./workbench/WorkspacePanel.js";
import { useState, useRef } from "react";
import type { ApiClient, ConnectorView, MessageView } from "@agent-platform/api-contracts";
import { useAction } from "../hooks/useAction.js";
import { useCompact } from "../hooks/useCompact.js";
import { useConversations } from "./workbench/useConversations.js";
import { useMessageFeed } from "./workbench/useMessageFeed.js";
import { ConversationDirectory } from "./workbench/ConversationDirectory.js";
import { ConversationDialogs } from "./workbench/ConversationDialogs.js";
import { WorkbenchHeader } from "./workbench/WorkbenchHeader.js";
import { SubagentControlBar } from "./workbench/SubagentControlBar.js";
import { MessageComposer } from "./workbench/MessageComposer.js";
import { MessageLog } from "./workbench/MessageLog.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";
export function Workbench({
  api,
  connectors,
  actions,
}: {
  api: ApiClient;
  connectors: ConnectorView[];
  actions?: HTMLElement | null;
}) {
  const [workspace, setWorkspace] = useState<"idle" | "open" | "hidden">("idle");
  const [workspaceWide, setWorkspaceWide] = useState(false);
  const showingWorkspace = workspace === "open";
  function hideWorkspace() {
    setWorkspace("hidden");
    setWorkspaceWide(false);
  }
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<MessageView | null>(null);
  const [pinnedRun, setPinnedRun] = useState<string | null>(null);
  const [inspectorDismissed, setInspectorDismissed] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
  const compact = useCompact();
  const docked = showingWorkspace && !compact;
  const [directoryVisible, setDirectoryVisible] = useState(() => {
    try {
      return localStorage.getItem("wb.showConversations") === "true";
    } catch {
      return false;
    }
  });
  function toggleDirectory() {
    const next = !directoryVisible || focus;
    setDirectoryVisible(next);
    try {
      localStorage.setItem("wb.showConversations", String(next));
    } catch {
      /* Session only */
    }
    setWorkspaceWide(false);
    setInspectorWide(false);
  }
  const panel = useRef<HTMLElement>(null);
  const composer = useRef<HTMLTextAreaElement | null>(null);
  const inspectorTrigger = useRef<HTMLButtonElement | null>(null);
  const action = useAction();

  function focusComposer() {
    composer.current?.focus();
  }
  const conversation = useConversations(
    api,
    connectors,
    () => {
      setQuote(null);
      setText("");
      setPinnedRun(null);
      setInspectorDismissed(false);
      action.reset();
    },
    focusComposer,
  );
  const { currentId, selectionKey, writable, emptyDraft } = conversation;
  const feed = useMessageFeed(api, currentId, selectionKey);
  const { latestRunId } = feed;
  function inspect(runId: string, trigger: HTMLButtonElement) {
    if (compact && showingWorkspace) hideWorkspace();
    setWorkspaceWide(false);
    inspectorTrigger.current = trigger;
    setInspectorWide(false);
    setPinnedRun(runId);
    setInspectorDismissed(false);
  }
  const inspectedRun =
    inspectorDismissed || (compact && showingWorkspace) || (docked && workspaceWide)
      ? null
      : (pinnedRun ?? (!compact ? latestRunId : null));
  const focusSandbox = docked && workspaceWide;
  const focusTrace = !compact && inspectorWide && !!inspectedRun && !focusSandbox;
  const focus = focusSandbox || focusTrace;
  const shown = panels.filter((p) =>
    p === "sandbox" ? docked && !focusTrace : p === "trace" ? !!inspectedRun && !compact : !focus,
  );
  const autoFollowingLatest = Boolean(inspectedRun && !pinnedRun && inspectedRun === latestRunId);
  return (
    <>
      <h1 className="sr-only">调试工作台</h1>
      {actions &&
        createPortal(
          <div className="workbench-switch" role="group" aria-label="工作台面板">
            <button
              title={directoryVisible && !focus ? "收起会话列表" : "展开会话列表"}
              aria-pressed={directoryVisible && !focus}
              aria-expanded={directoryVisible && !focus}
              aria-label={directoryVisible && !focus ? "收起会话列表" : "展开会话列表"}
              onClick={toggleDirectory}
            >
              {directoryVisible && !focus ? (
                <PanelLeftClose size={15} />
              ) : (
                <PanelLeftOpen size={15} />
              )}
              会话
            </button>
            <button
              aria-pressed={Boolean(inspectedRun)}
              disabled={!pinnedRun && !latestRunId}
              onClick={(event) => {
                if (inspectedRun) {
                  setInspectorWide(false);
                  setInspectorDismissed(true);
                  setPinnedRun(null);
                } else if (pinnedRun || latestRunId) {
                  if (compact && showingWorkspace) hideWorkspace();
                  setWorkspaceWide(false);
                  setInspectorDismissed(false);
                  if (compact) inspect((pinnedRun ?? latestRunId)!, event.currentTarget);
                }
              }}
            >
              <Activity size={15} />
              执行链路
            </button>
            <button
              aria-pressed={showingWorkspace && !focusTrace}
              onClick={() => {
                setInspectorWide(false);
                if (showingWorkspace && !focusTrace) hideWorkspace();
                else setWorkspace("open");
              }}
            >
              <FolderOpen size={15} />
              沙箱工作区
            </button>
          </div>,
          actions,
        )}
      <div
        className={[
          "workbench",
          (!directoryVisible || focus) && "wb-hide-directory",
          shown.length > 1 && "workbench--sandbox",
        ]
          .filter(Boolean)
          .join(" ")}
      >
        <ConversationDirectory {...conversation.directoryProps} busy={action.pending} />
        <DockPanels visible={shown} compact={compact}>
          <section ref={panel} className="surface conversation-panel" aria-label="连接器会话">
            <WorkbenchHeader api={api} conversation={conversation} />
            <SubagentControlBar
              api={api}
              conversationId={currentId ?? null}
              onInspectRun={inspect}
            />
            <MessageLog
              api={api}
              feed={feed}
              selectionKey={selectionKey}
              emptyDraft={emptyDraft}
              writable={writable}
              inspectedRun={inspectedRun}
              inspect={inspect}
              onQuote={setQuote}
              focusComposer={focusComposer}
            />
            <MessageComposer
              panel={panel}
              api={api}
              conversation={conversation}
              action={action}
              composer={composer}
              quote={quote}
              setQuote={setQuote}
              text={text}
              setText={setText}
              onSent={() => {
                setPinnedRun(null);
                setInspectorDismissed(false);
                feed.resource.refresh();
                conversation.refresh();
              }}
            />{" "}
          </section>

          {workspace !== "idle" && (
            <WorkspacePanel
              api={api}
              conversationKey={currentId}
              open={showingWorkspace}
              compact={compact}
              wide={workspaceWide}
              toggleWide={() => setWorkspaceWide((v) => !v)}
              close={hideWorkspace}
            />
          )}

          {inspectedRun && (
            <ExecutionInspector
              key={inspectedRun}
              api={api}
              runId={inspectedRun}
              autoFollowing={autoFollowingLatest}
              wide={focusTrace}
              onToggleWide={() => setInspectorWide((prev) => !prev)}
              onClose={() => {
                const trigger = inspectorTrigger.current;
                setPinnedRun(null);
                setInspectorWide(false);
                setInspectorDismissed(true);
                requestAnimationFrame(() => trigger?.focus());
              }}
            />
          )}
        </DockPanels>
      </div>
      <ConversationDialogs {...conversation.dialogs} />{" "}
    </>
  );
}
