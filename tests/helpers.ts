import { setTimeout } from "node:timers/promises";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { now, type MessageEvent } from "@agent-platform/protocol";

export function event(seq = 1, text = "你好", mentionBot = true): MessageEvent {
  return {
    v: 1,
    kind: "event",
    seq,
    ts: now(),
    payload: {
      type: "message.created",
      self: false,
      message: {
        messageId: `message-${seq}`,
        conversation: { platform: "mock", conversationId: "group", kind: "group", name: "开发群" },
        sender: { platform: "mock", userId: "alice", nickname: "Alice" },
        segments: [
          ...(mentionBot
            ? [{ type: "mention" as const, user: { platform: "mock", userId: "bot" } }]
            : []),
          { type: "text", text },
        ],
        sentAt: now(),
      },
    },
  };
}
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeout = 5000,
): Promise<void> {
  const started = Date.now();
  while (!(await condition())) {
    if (Date.now() - started > timeout) throw new Error("Condition timed out");
    await setTimeout(25);
  }
}
export async function temporaryDirectory(label: string): Promise<string> {
  const root = join(tmpdir(), "opencode");
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, `agent-platform-${label}-`));
}
