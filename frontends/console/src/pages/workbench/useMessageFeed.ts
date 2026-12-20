import { useCallback, useEffect, useRef, useState } from "react";

import type { ApiClient, MessageView } from "@agent-platform/api-contracts";

import { useResource } from "../../hooks/useResource.js";

export function useMessageFeed(
  api: ApiClient,
  currentId: string | undefined,
  selectionKey: string | undefined,
) {
  const log = useRef<HTMLDivElement>(null);
  const initialized = useRef<string | null>(null);
  const [olderState, setOlderState] = useState<{
    conversationId: string;
    messages: MessageView[];
    nextCursor: string | null;
  } | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const resource = useResource(
    useCallback(async () => {
      if (!currentId)
        return {
          messages: [],
          nextCursor: null as string | null,
          runs: [],
          systemEvents: [],
        };
      const [page, runs, systemEvents] = await Promise.all([
        api.messages(currentId),
        api.runs(),
        api.conversationSystemEvents(currentId).catch(() => []),
      ]);
      return {
        messages: page.items,
        nextCursor: page.nextCursor,
        runs: runs.items.filter((run) => run.conversationKey === currentId),
        systemEvents,
      };
    }, [api, currentId]),
    currentId ? 1000 : undefined,
    { scope: api, key: `workbench:messages:${currentId ?? ""}` },
  );
  const data = resource.data;
  const activeOlder = olderState?.conversationId === currentId ? olderState : null;
  const allMessages = (() => {
    const latest = data?.messages ?? [];
    if (!activeOlder?.messages.length) return latest;
    const seen = new Set<string>();
    const merged: MessageView[] = [];
    for (const msg of [...activeOlder.messages, ...latest]) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      merged.push(msg);
    }
    return merged;
  })();
  const loadMoreCursor = activeOlder ? activeOlder.nextCursor : (data?.nextCursor ?? null);
  async function loadEarlierMessages() {
    if (!currentId || !loadMoreCursor || loadingOlder) return;
    setLoadingOlder(true);
    const element = log.current;
    const prevHeight = element?.scrollHeight ?? 0;
    const prevTop = element?.scrollTop ?? 0;
    try {
      const page = await api.messages(currentId, loadMoreCursor);
      setOlderState((prev) => ({
        conversationId: currentId,
        messages:
          prev?.conversationId === currentId ? [...page.items, ...prev.messages] : page.items,
        nextCursor: page.nextCursor,
      }));
      requestAnimationFrame(() => {
        if (element) element.scrollTop = prevTop + (element.scrollHeight - prevHeight);
      });
    } finally {
      setLoadingOlder(false);
    }
  }
  const pending = data?.runs.filter((run) => ["pending", "running"].includes(run.state)) ?? [];
  // Default right-hand inspector to the latest active/completed run in this conversation on desktop.
  const latestRunId = (() => {
    const latestPending = pending.at(-1)?.id;
    if (latestPending) return latestPending;
    for (let i = allMessages.length - 1; i >= 0; i--) {
      const msg = allMessages[i]!;
      if (msg.self && msg.runId) return msg.runId;
    }
    return data?.runs[0]?.id ?? null;
  })();
  const deliveredCountFor = (runId: string) =>
    data?.messages.filter((message) => message.self && message.runId === runId).length ?? 0;
  const runById = (id: string | undefined) =>
    id ? data?.runs.find((run) => run.id === id) : undefined;
  const scrollIfNearBottom = useCallback(() => {
    const element = log.current;
    if (!element) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 240)
      element.scrollTop = element.scrollHeight;
  }, []);
  useEffect(() => {
    const element = log.current;
    if (!element || !data) return;
    const conversationId = selectionKey ?? "";
    if (initialized.current !== conversationId) {
      initialized.current = conversationId;
      element.scrollTop = element.scrollHeight;
      return;
    }
    scrollIfNearBottom();
  }, [data?.messages.length, pending.length, selectionKey, scrollIfNearBottom]);
  return {
    log,
    resource,
    data,
    allMessages,
    pending,
    latestRunId,
    loadMoreCursor,
    loadingOlder,
    loadEarlierMessages,
    runById,
    deliveredCountFor,
    scrollIfNearBottom,
  };
}
