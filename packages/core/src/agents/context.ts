import { now, type Role } from "@agent-platform/protocol";
import type { ArchivedMessage } from "@agent-platform/store";

export function assembleContext(
  current: ArchivedMessage,
  history: ArchivedMessage[],
  role: Role,
): string {
  // Stable instructions stay in system; dynamic data is passed separately at the end.
  return JSON.stringify({
    conversation: current.message.conversation,
    historyMessageCount: history.length,
    actor: { ...current.message.sender, role },
    time: now(),
  });
}
