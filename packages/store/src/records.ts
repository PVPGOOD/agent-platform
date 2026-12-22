import type { Message, SendAction } from "@agent-platform/protocol";

export interface ArchivedMessage {
  id: string;
  connectorId: string;
  conversationKey: string;
  /** Canonical platform_users.id resolved at connector ingest boundary (absent for self messages). */
  userId?: string;
  message: Message;
  self: boolean;
  receivedAt?: string;
  replay?: "pending" | "archived" | "reply";
}
export interface RunRecord {
  guideReads?: { role: string; names: string[] };
  selectionOf?: string;
  mergedInputs?: { messageId: string; kind: "append" | "selection"; at: string }[];
  id: string;
  ticketId: string;
  messageId: string;
  conversationKey: string;
  actorId: string;
  state: "pending" | "running" | "done" | "failed";
  createdAt: string;
  updatedAt: string;
  modelId?: string;
  output?: string;
  error?: string;
  trace: { stage: string; at: string; detail: string }[];
  queueWaitMs?: number;
}
export interface DeliveryRecord {
  id: string;
  connectorId: string;
  runId: string;
  state: "pending" | "sending" | "sent" | "unknown" | "failed";
  action: SendAction;
  messageId?: string;
  error?: string;
}
export interface ExecutionNode {
  id: string;
  runId: string;
  parentId: string | null;
  kind: "agent" | "llm" | "tool" | "dispatch";
  name: string;
  agentId: string;
  state: "running" | "done" | "failed";
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  firstTokenAt?: string;
  ttftMs?: number;
  ttftIncludesThinking?: boolean;
  modelId?: string;
  providerId?: string;
  remoteModelId?: string;
  contextWindow?: number;
  purpose?: string;
  usage?: {
    input: number;
    output: number;
    estimated?: boolean;
    cachedInput?: number;
    costUsd?: number;
    cacheWrite?: number;
    upstreamProvider?: string;
  };
  simulated?: boolean;
  request?: unknown;
  output?: unknown;
  modelOutput?: unknown;
  error?: string;
}
