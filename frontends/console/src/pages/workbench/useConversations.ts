import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import type { ApiClient, ConnectorView, ConversationView } from "@agent-platform/api-contracts";

import { useResource } from "../../hooks/useResource.js";
import { useAction } from "../../hooks/useAction.js";

import {
  draftKey,
  type ConversationTarget,
  type LocalConversation,
} from "./ConversationDirectory.js";

const newConversationId = () =>
  `新对话-${Array.from(crypto.getRandomValues(new Uint8Array(2)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;

export function useConversations(
  api: ApiClient,
  connectors: ConnectorView[],
  onSwitch: () => void,
  focusComposer: () => void,
) {
  const [selected, setSelected] = useState("");
  const [activeDraft, setActiveDraft] = useState<LocalConversation | null>(null);
  const [emptyDraftId, setEmptyDraftId] = useState(newConversationId);
  const [drafts, setDrafts] = useState<LocalConversation[]>([]);
  const [creating, setCreating] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [newConnectorId, setNewConnectorId] = useState("");
  const [renameTarget, setRenameTarget] = useState<ConversationTarget | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<ConversationTarget | null>(null);
  const [batchDeleteTarget, setBatchDeleteTarget] = useState<{
    items: ConversationTarget[];
    label: string;
  } | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const directoryPanel = useRef<HTMLElement>(null);
  const renaming = useAction();
  const deletion = useAction();
  const directory = useResource(
    useCallback(() => api.conversations(), [api]),
    1000,
    {
      scope: api,
      key: "workbench-directory",
    },
  );
  const conversations = directory.data?.filter((item) => !removed.includes(item.id)) ?? [];
  useEffect(() => {
    const data = directory.data;
    if (data)
      setRemoved((ids) => {
        const remaining = ids.filter((id) => data.some((item) => item.id === id));
        return remaining.length === ids.length ? ids : remaining;
      });
  }, [directory.data]);
  const archivedDraft = (draft: LocalConversation) =>
    conversations.find(
      (item) => item.connectorId === draft.connectorId && item.externalId === draft.externalId,
    );
  const current = activeDraft
    ? archivedDraft(activeDraft)
    : selected
      ? conversations.find((item) => item.id === selected)
      : conversations[0];
  const currentId = current?.id;
  const mockOptions = connectors.flatMap(({ connected, connectorId, name }) =>
    connected && connectorId?.startsWith("mock-") ? [{ value: connectorId, label: name }] : [],
  );
  const canCreate = mockOptions.length > 0;
  const onlyMockId = mockOptions.length === 1 ? mockOptions[0]?.value : undefined;
  const selectedMockOnline = mockOptions.some((option) => option.value === newConnectorId);
  const emptyDraft =
    !activeDraft && directory.data && !directory.error && !conversations.length && onlyMockId
      ? { connectorId: onlyMockId, externalId: emptyDraftId }
      : null;
  const targetGroup = current?.externalId ?? activeDraft?.externalId ?? emptyDraft?.externalId;
  const sourceId = current?.connectorId ?? activeDraft?.connectorId ?? emptyDraft?.connectorId;
  const sourceConnector = connectors.find((connector) => connector.connectorId === sourceId);
  const writable =
    Boolean(targetGroup && mockOptions.some((option) => option.value === sourceId)) &&
    (!current || current.platform === "mock");
  const selectionKey = currentId ?? (activeDraft ? draftKey(activeDraft) : undefined);
  useEffect(() => {
    if (currentId && !selected) {
      setSelected(currentId);
      setActiveDraft(null);
    }
  }, [currentId, selected]);
  function switchConversation(id: string, draft: LocalConversation | null) {
    setSelected(id);
    setActiveDraft(draft);
    onSwitch();
  }
  async function renameConversation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    const nextName = renameValue.trim();
    const target = renameTarget;
    if ("id" in target) {
      const result = await renaming.execute(
        () => api.renameConversation(target.id, nextName),
        "会话名称已更新。",
      );
      if (!result.ok) return;
      directory.refresh();
    } else {
      const updated: LocalConversation = { connectorId: target.connectorId, externalId: nextName };
      setDrafts((items) =>
        items.map((item) => (draftKey(item) === draftKey(target) ? updated : item)),
      );
      if (activeDraft && draftKey(activeDraft) === draftKey(target)) setActiveDraft(updated);
    }
    setRenameTarget(null);
  }
  async function deleteConversation() {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const id = "id" in target ? target.id : draftKey(target);
    const result = await deletion.execute(async () => {
      if ("id" in target) await api.deleteConversation(id);
    }, "会话已删除。");
    if (!result.ok) return;
    if ("id" in target) {
      setRemoved((ids) => [...ids, id]);
      directory.refresh();
    }
    setDrafts((items) => items.filter((item) => draftKey(item) !== draftKey(target)));
    if (selectionKey === id)
      switchConversation(conversations.find((item) => item.id !== id)?.id ?? "", null);
    setDeleteTarget(null);
    requestAnimationFrame(() => {
      const panel = directoryPanel.current;
      (panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? panel)?.focus();
    });
  }
  async function deleteBatchConversations() {
    if (!batchDeleteTarget || !batchDeleteTarget.items.length) return;
    const targets = batchDeleteTarget.items;
    const persisted = targets.filter((item): item is ConversationView => "id" in item);
    const localDrafts = targets.filter((item): item is LocalConversation => !("id" in item));
    const localDraftKeys = new Set(localDrafts.map(draftKey));

    let deletedIds: string[] = [];
    let skippedCount = 0;

    const result = await deletion.execute(async () => {
      if (persisted.length > 0) {
        const res = await api.deleteConversations(persisted.map((item) => item.id));
        deletedIds = res.deletedIds;
        skippedCount = res.skippedIds.length;
      }
      const totalDeleted = deletedIds.length + localDrafts.length;
      if (skippedCount > 0) {
        return `已删除 ${totalDeleted} 个会话，另有 ${skippedCount} 个正在处理已跳过。`;
      }
      return `已删除 ${totalDeleted} 个会话。`;
    }, "批量删除完成。");

    if (!result.ok) return;
    const deletedSet = new Set(deletedIds);
    if (deletedIds.length > 0) {
      setRemoved((ids) => [...ids, ...deletedIds]);
      directory.refresh();
    }
    if (localDraftKeys.size > 0) {
      setDrafts((items) => items.filter((item) => !localDraftKeys.has(draftKey(item))));
    }
    if (selectionKey && (deletedSet.has(selectionKey) || localDraftKeys.has(selectionKey))) {
      const remaining = conversations.find((item) => !deletedSet.has(item.id));
      switchConversation(remaining?.id ?? "", null);
    }
    setBatchDeleteTarget(null);
    requestAnimationFrame(() => {
      const panel = directoryPanel.current;
      (panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? panel)?.focus();
    });
  }
  useEffect(() => {
    if (!deletion.success) return;
    const timer = window.setTimeout(() => deletion.reset(), 3000);
    return () => window.clearTimeout(timer);
  }, [deletion.success, deletion.reset]);

  function activateDraft() {
    if (emptyDraft) {
      setSelected("");
      setActiveDraft(emptyDraft);
      setDrafts((items) => [...items, emptyDraft]);
      setEmptyDraftId(newConversationId());
    }
  }
  function createDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!newGroup.trim() || !selectedMockOnline) return;
    const draft = { connectorId: newConnectorId, externalId: newGroup.trim() };
    const existing = archivedDraft(draft);
    if (existing) switchConversation(existing.id, null);
    else {
      setDrafts((items) =>
        items.some((item) => draftKey(item) === draftKey(draft)) ? items : [...items, draft],
      );
      switchConversation("", draft);
    }
    setCreating(false);
    setNewGroup("");
    requestAnimationFrame(focusComposer);
  }
  function onRename(target: ConversationTarget) {
    renaming.reset();
    setRenameTarget(target);
    setRenameValue("id" in target ? target.name : target.externalId);
  }
  return {
    activeDraft,
    current,
    currentId,
    sourceId,
    targetGroup,
    writable,
    emptyDraft,
    sourceConnector,
    selectionKey,
    activateDraft,
    refresh: directory.refresh,
    onRename,
    directoryProps: {
      panelRef: directoryPanel,
      conversations,
      connectors,
      drafts: drafts.filter((draft) => !archivedDraft(draft)),
      selected: selectionKey,
      canCreate,
      feedback: deletion.success,
      loading: directory.loading,
      error: directory.error,
      onSelect: (id: string) => {
        if (id !== selectionKey) switchConversation(id, null);
      },
      onDraft: (draft: LocalConversation) => {
        if (draftKey(draft) !== selectionKey) switchConversation("", draft);
      },
      onCreate: () => {
        setNewGroup(newConversationId());
        setNewConnectorId(onlyMockId ?? "");
        setCreating(true);
      },
      onRename,
      onDelete: (target: ConversationTarget) => {
        deletion.reset();
        setDeleteTarget(target);
      },
      onBatchDelete: (items: ConversationTarget[], label: string) => {
        deletion.reset();
        setBatchDeleteTarget({ items, label });
      },
      retry: directory.refresh,
    },
    dialogs: {
      creating,
      setCreating,
      newGroup,
      setNewGroup,
      newConnectorId,
      setNewConnectorId,
      renameTarget,
      setRenameTarget,
      renameValue,
      setRenameValue,
      deleteTarget,
      setDeleteTarget,
      batchDeleteTarget,
      setBatchDeleteTarget,
      renaming,
      deletion,
      mockOptions,
      canCreate,
      selectedMockOnline,
      createDraft,
      renameConversation,
      deleteConversation,
      deleteBatchConversations,
    },
  };
}
export type Conversations = ReturnType<typeof useConversations>;
