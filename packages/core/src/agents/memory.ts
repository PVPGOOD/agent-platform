import { z } from "zod";
import { identityKey, messageText } from "@agent-platform/protocol";
import type { AgentDefinition } from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import type { AgentRunner } from "./runner.js";

const resultSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        kind: z.enum(["profile", "preference", "consensus", "decision"]),
        slot: z.string().trim().min(1).max(48),
        content: z.string().trim().min(1).max(500),
        evidence: z.array(z.string()).min(1).max(8),
      }),
    )
    .max(8),
});

export async function organizeMemory(
  store: PlatformStore,
  runner: AgentRunner,
  agent: AgentDefinition,
  current: ArchivedMessage,
  signal: AbortSignal,
): Promise<number> {
  if (!messageText(current.message).trim()) return 0;
  const recent = store.archive
    .historyThrough(current.id, current.conversationKey)
    .filter((message) => !message.self && messageText(message.message).trim())
    .slice(-8);
  const evidence = new Map(recent.map((item) => [item.id, identityKey(item.message.sender)]));
  const output = await runner.run(
    agent,
    {
      input: JSON.stringify({
        trigger: current.id,
        messages: recent.map(({ id, message }) => ({
          id,
          speaker: identityKey(message.sender),
          text: messageText(message).slice(0, 1600),
        })),
        existing: store.memory
          .recall(current)
          .map(({ kind, slot, content }) => ({ kind, slot, content })),
      }),
      context: "",
      signal,
    },
    () => {},
  );
  signal.throwIfAborted();
  const items = resultSchema.parse(JSON.parse(output.output)).items;
  let accepted = 0;
  const seen = new Set<string>();
  for (const item of items) {
    const ids = new Set(item.evidence);
    if (!ids.has(current.id) || [...ids].some((id) => !evidence.has(id))) continue;
    const group = item.kind === "consensus" || item.kind === "decision";
    if (group ? new Set([...ids].map((id) => evidence.get(id))).size < 2 : ids.size !== 1) continue;
    const key = JSON.stringify([item.kind, item.slot]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (store.memory.capture(current, item.kind, item.slot, item.content, [...ids])) accepted++;
  }
  return accepted;
}
