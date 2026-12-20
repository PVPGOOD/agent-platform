import { useState, useRef } from "react";
import type { ApiClient, ConnectorView, MessageView } from "@agent-platform/api-contracts";
import { useAction } from "../hooks/useAction.js";
import { useCompact } from "../hooks/useCompact.js";
import { useConversations } from "./workbench/useConversations.js";
import { useMessageFeed } from "./workbench/useMessageFeed.js";
import { ConversationDirectory } from "./workbench/ConversationDirectory.js";
import { ConversationDialogs } from "./workbench/ConversationDialogs.js";
import { WorkbenchHeader } from "./workbench/WorkbenchHeader.js";
import { MessageComposer } from "./workbench/MessageComposer.js";
import { MessageLog } from "./workbench/MessageLog.js";
import { ExecutionInspector } from "./workbench/ExecutionInspector.js";
export function Workbench({ api, connectors }: { api: ApiClient; connectors: ConnectorView[] }) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<MessageView | null>(null);
  const [pinnedRun, setPinnedRun] = useState<string | null>(null);
  const [inspectorDismissed, setInspectorDismissed] = useState(false);
  const [inspectorWide, setInspectorWide] = useState(false);
  const compact = useCompact();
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
    inspectorTrigger.current = trigger;
    setPinnedRun(runId);
    setInspectorDismissed(false);
  }
  const inspectedRun = inspectorDismissed ? null : (pinnedRun ?? (!compact ? latestRunId : null));
  const autoFollowingLatest = Boolean(inspectedRun && !pinnedRun && inspectedRun === latestRunId);
  return (
    <>
      <h1 className="sr-only">调试工作台</h1>
      <div
        className={`workbench ${inspectedRun ? "workbench--inspecting" : ""} ${inspectedRun && inspectorWide ? "workbench--inspecting-wide" : ""}`}
      >
        <ConversationDirectory {...conversation.directoryProps} busy={action.pending} />{" "}
        <section ref={panel} className="surface conversation-panel" aria-label="连接器会话">
          <WorkbenchHeader api={api} conversation={conversation} />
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
        {inspectedRun && (
          <ExecutionInspector
            key={inspectedRun}
            api={api}
            runId={inspectedRun}
            autoFollowing={autoFollowingLatest}
            wide={inspectorWide}
            onToggleWide={() => setInspectorWide((prev) => !prev)}
            onClose={() => {
              const trigger = inspectorTrigger.current;
              setPinnedRun(null);
              setInspectorDismissed(true);
              requestAnimationFrame(() => trigger?.focus());
            }}
          />
        )}
      </div>
      <ConversationDialogs {...conversation.dialogs} />{" "}
    </>
  );
}
