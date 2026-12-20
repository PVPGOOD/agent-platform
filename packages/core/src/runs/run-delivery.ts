import { now, type UserRef } from "@agent-platform/protocol";
import type {
  ArchivedMessage,
  DeliveryRecord,
  PlatformStore,
  RunRecord,
} from "@agent-platform/store";
import { buildOutboundSegments, shouldAttachQuote } from "../delivery/mentions.js";
import type { RunCoordinator, ActiveRunState, ExecuteOptions } from "./run-coordinator.js";
export function createRunDelivery({
  store,
  botUserId,
  coordinator,
  archived,
  run,
  activeRun,
  execOptions,
  isGroup,
  recoveryReply,
  runStartedAtMs,
  state,
}: {
  store: PlatformStore;
  botUserId: string;
  coordinator: RunCoordinator;
  archived: ArchivedMessage;
  run: RunRecord;
  activeRun: ActiveRunState | undefined;
  execOptions: ExecuteOptions | undefined;
  isGroup: boolean;
  recoveryReply: boolean;
  runStartedAtMs: number;
  state: () => { controlTurn: boolean; knownParticipants: UserRef[]; switchedSpeaker: boolean };
}) {
  return (text: string, bubbleIndex: number, interim = false): DeliveryRecord => {
    const { controlTurn, knownParticipants, switchedSpeaker } = state();
    const id = crypto.randomUUID();
    const targetMsg = activeRun?.latestTargetMessage ?? archived;
    const participants = activeRun?.joinedMembers.length
      ? [...knownParticipants, ...activeRun.joinedMembers]
      : knownParticipants;
    const built = buildOutboundSegments(text, participants, {
      isGroup,
      botUserId: botUserId,
    });
    const latestHumanId = coordinator.latestHumanMessageId(archived.conversationKey);
    const hasInterveningMessages = Boolean(latestHumanId && latestHumanId !== targetMsg.id);
    const hadToolCalls = store.executions
      .list(run.id)
      .some((node) => node.kind === "tool" || node.kind === "dispatch");
    const withQuote = shouldAttachQuote({
      isGroup,
      bubbleIndex,
      recoveryReply,
      controlTurn,
      forceQuote: execOptions?.forceQuote || activeRun?.forceQuote,
      mergedAppendCount: activeRun?.absorbedCount ?? 0,
      hasInterveningMessages,
      hadToolCalls,
      elapsedMs: Date.now() - runStartedAtMs,
      switchedSpeaker,
      startsWithMentionOfTarget: built.startsWithMentionOf(targetMsg.message.sender.userId),
    });
    if (activeRun && !interim) activeRun.outputDelivered = true;
    return {
      id,
      connectorId: archived.connectorId,
      runId: run.id,
      state: "pending",
      action: {
        v: 1,
        kind: "action",
        id,
        ts: now(),
        payload: {
          type: "message.send",
          conversation: archived.message.conversation,
          segments: [
            ...(withQuote
              ? [{ type: "quote" as const, messageId: targetMsg.message.messageId }]
              : []),
            ...built.segments,
          ],
        },
      },
    };
  };
}
