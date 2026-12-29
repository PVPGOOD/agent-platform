import type { PayloadRefTable, ToolContext } from "@agent-platform/tools";
import type { AgentDefinition } from "@agent-platform/domains";
import type { PlatformStore, SubagentSession } from "@agent-platform/store";
import type { AgentResult, TraceSink } from "./runner.js";
import { ExecutionBudgetError } from "./runner.js";
import type { WorkerControl } from "./live-run.js";
import type { TaskEvidence } from "./task-evidence.js";
import { clampSubagentOutput } from "./tool-pipeline.js";
import { researchExcerpt } from "./research-session.js";

export interface WorkerTaskOutcomeState {
  sessionId: string;
  checkpoints: string[];
  evidence: TaskEvidence;
  control: WorkerControl;
  workerSkills: Set<string>;
}

export function buildWorkerHandoffs(params: {
  outcomes: readonly PromiseSettledResult<AgentResult>[];
  taskState: readonly WorkerTaskOutcomeState[];
  effectiveTasks: readonly string[];
  templateName: string;
  child: AgentDefinition;
  guides: readonly { name: string }[];
  previous?: SubagentSession | undefined;
  runId: string;
  conversationKey: string;
  actorId: string;
  role: ToolContext["role"];
  store: PlatformStore;
  sessions: Map<string, SubagentSession>;
  refTable: PayloadRefTable;
  trace: TraceSink;
}) {
  return params.outcomes.map((outcome, idx) => {
    const { sessionId, checkpoints, evidence, control, workerSkills } = params.taskState[idx]!;
    const notes = checkpoints.filter(
      (finding) => outcome.status !== "fulfilled" || finding !== outcome.value.output,
    );
    const report = [
      ...(outcome.status === "fulfilled" ? [outcome.value.output] : []),
      ...notes,
    ].join("\n");
    const scope = evidence.handoff(params.refTable.expandText(report));
    const partial = {
      cost: control.context.snapshot(),
      ...scope,
      ...(notes.length ? { findings: notes, untrusted: true } : {}),
    };

    if (control.stopped === "destroy") {
      if (params.previous) {
        params.store.subagents.close(sessionId, params.conversationKey, params.actorId);
      }
      params.sessions.delete(sessionId);
      return { sessionId, status: "destroyed" };
    }
    if (!control.stopped && outcome.status !== "fulfilled") {
      return {
        agentId: params.child.id,
        status: "failed",
        ...partial,
        gap:
          outcome.reason instanceof ExecutionBudgetError
            ? outcome.reason.message
            : notes.length
              ? "子任务未完成，仅有阶段性发现"
              : "子任务未完成；没有可用结论",
      };
    }

    const clamped = outcome.status === "fulfilled" ? clampSubagentOutput(outcome.value.output) : "";
    const usedRefs = params.refTable.extractUsedRefs(clamped);
    const round = {
      task: researchExcerpt(params.effectiveTasks[idx]!, 220),
      findings: [
        ...(clamped ? [researchExcerpt(params.refTable.expandText(clamped), 900)] : []),
        ...notes.slice(-3).map((n) => researchExcerpt(params.refTable.expandText(n), 300)),
      ],
      recordIds: [...evidence.records].slice(-8),
      ...scope,
    };
    const session: SubagentSession = {
      sessionId,
      role: params.role,
      template: params.templateName,
      runId: params.runId,
      skillKeys: [...new Set([...workerSkills, ...params.guides.map((g) => g.name)])].slice(-12),
      rounds: [round, ...(params.previous?.rounds.slice(0, 2) ?? [])],
    };
    params.store.subagents.save(session, params.conversationKey, params.actorId);
    params.sessions.set(sessionId, session);

    params.trace(
      "subagent.handoff",
      JSON.stringify({
        agent: params.child.id,
        template: params.templateName,
        sessionId,
        status: control.stopped ? (control.stopped === "pause" ? "paused" : "partial") : "done",
        outputChars: clamped.length,
      }),
    );

    if (control.stopped) {
      return {
        sessionId,
        status: control.stopped === "pause" ? "paused" : "partial",
        ...partial,
        recordIds: round.recordIds,
        gap: "已停止取证，仅根据已获得的材料回答，不足请明确说明",
      };
    }

    return {
      agentId: params.child.id,
      status: "done",
      sessionId,
      output: clamped,
      ...partial,
      ...(usedRefs ? { refs: usedRefs } : {}),
    };
  });
}
