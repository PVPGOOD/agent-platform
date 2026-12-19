import type { PlatformStore, RunRecord } from "@agent-platform/store";

// References are local to a single run. Older handoffs may still contain placeholders.
export function researchExcerpt(text: string, limit: number) {
  const clean = text.replace(/\$r\d+\b/g, "[旧引用，需核对原文]").trim();
  if (clean.length <= limit) return clean;
  // Worker reports commonly end with the unresolved questions and limits of the search.
  const marker = "\n[…中间省略，非全文…]\n";
  if (limit <= marker.length) return "…";
  const tail = Math.ceil((limit - marker.length) / 3);
  return clean.slice(0, limit - marker.length - tail) + marker + clean.slice(-tail);
}

/** Materialize a bounded view over persisted executions. Only start from an eligible delivered run. */
export function researchSession(store: PlatformStore, latest: RunRecord) {
  const rounds: { at: string; findings: string[]; recordIds: string[] }[] = [];
  const visited = new Set<string>();
  let run: RunRecord | undefined = latest;
  while (
    run?.output &&
    run.state === "done" &&
    run.actorId === latest.actorId &&
    run.conversationKey === latest.conversationKey &&
    visited.size < 3 &&
    !visited.has(run.id)
  ) {
    visited.add(run.id);
    const notes = store.executions.researchNotes(run.id);
    const findings: string[] = [];
    let remaining = 1800;
    for (const { finding, task } of notes) {
      if (!finding || remaining <= 0) continue;
      const value = researchExcerpt(finding, Math.min(remaining, task ? 900 : 400));
      if (!findings.includes(value)) {
        findings.push(value);
        remaining -= value.length;
      }
    }
    rounds.push({
      at: run.createdAt,
      findings: findings.length ? findings : [researchExcerpt(run.output, 900)],
      recordIds: store.research.recordIdsForRun(run.id).slice(-8),
    });
    const previous = notes.find((note) => note.previous)?.previous;
    run = previous ? store.runs.get(previous) : undefined;
  }
  return { id: latest.id, untrusted: true, rounds };
}
