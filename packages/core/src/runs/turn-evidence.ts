import { restoreGuides } from "../agents/skill-reuse.js";
import type { Role } from "@agent-platform/protocol";
import {
  SYSTEM_SKILLS,
  isBuiltInDefaultPersona,
  readSkills,
  resolveCurrentGuideKey,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import { contextualMessageText } from "../agents/context.js";
import { researchSession } from "../agents/research-session.js";
import type { ExecuteOptions } from "./run-coordinator.js";

function getPersonaScenes(): readonly string[] {
  return SYSTEM_SKILLS.find((s) => s.name === "system_persona_core")?.scenePages ?? [];
}

function usesPersonaPages(agent: AgentDefinition) {
  return (
    agent.id === "chat.main" &&
    agent.persona?.enabled &&
    isBuiltInDefaultPersona(agent.persona) &&
    agent.allowedTools.includes("skills_read")
  );
}

export function turnPersonaPage(agent: AgentDefinition, scene?: string) {
  if (
    !usesPersonaPages(agent) ||
    !scene ||
    !getPersonaScenes().some((line) => line.split(":")[0] === scene)
  )
    return;
  const key = "system_persona_core/" + scene + ".md";
  const page = readSkills([key], { agentId: agent.id }).references[0];
  return page && { key, content: page.content };
}

/** Resolve the turn against delivered, actor-scoped evidence before building the live context. */
export function prepareTurnEvidence({
  archived,
  quoted,
  botUserId,
  store,
  run,
  execOptions,
  agent,
  recoveryReply,
  role,
}: {
  archived: ArchivedMessage;
  quoted: ArchivedMessage[];
  botUserId: string;
  store: PlatformStore;
  run: RunRecord;
  execOptions: ExecuteOptions | undefined;
  agent: AgentDefinition;
  recoveryReply: boolean;
  role: Role;
}) {
  const quotedReply = quoted.find(({ self }) => self);
  const quotedResearchRun =
    execOptions?.selectionRunId ??
    (quotedReply
      ? store.deliveries.runForMessage(
          quotedReply.connectorId,
          quotedReply.message.conversation.platform,
          quotedReply.message.conversation.conversationId,
          quotedReply.message.messageId,
        )
      : undefined);
  const researchThreads =
    !recoveryReply && agent.allowedTools.includes("subagent_spawn")
      ? store.runs.recentDeliveredResearch(archived, run.actorId, quotedResearchRun)
      : [];
  const visibleResearchThreads = researchThreads.map(({ id, messageId, createdAt }) => {
    const original = store.archive.messageById(archived.conversationKey, messageId);
    return {
      id,
      askedAt: createdAt,
      question: original ? contextualMessageText(original.message, botUserId).slice(0, 200) : "",
      ...(id === quotedResearchRun ? { quoted: true as const } : {}),
    };
  });

  const keys = new Set<string>();
  const recent =
    agent.allowedTools.includes("skills_read") && !recoveryReply
      ? store.runs.recentGuides(run, role).flatMap((raw) => {
          const resolved = resolveCurrentGuideKey(raw, agent.id);
          return resolved ? [resolved] : [];
        })
      : [];
  const resume = restoreGuides(agent.id, keys, [], recent);
  const recentPersonaRefs = usesPersonaPages(agent)
    ? recent.filter((key) => key.startsWith("system_persona_core/"))
    : [];
  const recentTopSkills = recent.filter(
    (key) => !key.startsWith("system_persona_core/") && !key.includes("/") && !keys.has(key),
  );
  for (const key of recent) {
    keys.add(key);
  }
  const recentPersonaNote =
    recentPersonaRefs.length > 0
      ? "近期已读语感页：" +
        recentPersonaRefs.join("、") +
        "（沿用当前语感，勿重复调用 skills_read；仅在场景或语气明显切换时补读其他页）。"
      : undefined;
  const recentSkillNote =
    recentTopSkills.length > 0
      ? "近期已读按需技能：" +
        recentTopSkills.join("、") +
        "（已在当前对话读过，勿重复调用 skills_read；仅在需要未读子参考页时补读）。"
      : undefined;
  const fallback =
    !recentPersonaRefs.length &&
    !recoveryReply &&
    !execOptions?.followUpHint &&
    usesPersonaPages(agent)
      ? "请根据上下文自行选择语感页，用 skills_read 读取 system_persona_core/页名.md。严格格式或不适用时略过。可选页 " +
        getPersonaScenes().join("，")
      : undefined;
  const mainGuides = {
    keys,
    tail:
      [resume, recentSkillNote, recentPersonaNote, fallback].filter(Boolean).join("\n") ||
      undefined,
  };

  const match = visibleResearchThreads.findIndex((thread) => thread.quoted);
  const selectedResearch =
    visibleResearchThreads.length && match >= 0 ? researchThreads[match] : undefined;
  const reuseAllowed = !recoveryReply && agent.allowedTools.includes("subagent_spawn");
  const active = reuseAllowed
    ? store.subagents
        .recent(archived, run.actorId, quotedResearchRun)
        .filter((s) => s.role === role)
    : [];
  const sessions = new Map(active.map((s) => [s.sessionId, s]));
  const excerpts = reuseAllowed
    ? store.executions.recentExcerpts(
        archived.conversationKey,
        run.actorId,
        archived.message.sentAt,
      )
    : [];
  const selected = active.find(
    (s) => s.runId === (execOptions?.selectionRunId ?? selectedResearch?.id),
  );
  const session = selected
    ? {
        id: selected.runId,
        sessionId: selected.sessionId,
        untrusted: true,
        rounds: selected.rounds,
      }
    : selectedResearch && !store.subagents.managed(selectedResearch.id)
      ? researchSession(store, selectedResearch)
      : undefined;
  const subagents = active.map(({ sessionId, template, rounds }) => {
    const latest = rounds[0]!;
    const sources = latest.recordIds.flatMap((recordId) => {
      const record = store.research.get(recordId);
      return record ? [{ recordId, tool: record.tool, title: record.title.slice(0, 70) }] : [];
    });
    return {
      sessionId,
      template,
      task: latest.task,
      ...(selected?.sessionId !== sessionId && latest.evidenceScope?.excerpts
        ? { excerpts: latest.evidenceScope.excerpts }
        : {}),
      untrusted: true,
      ...(sources.length ? { sources } : {}),
      ...(selected?.sessionId === sessionId ? {} : { finding: latest.findings[0]?.slice(0, 260) }),
    };
  });

  return {
    mainGuides,
    visibleResearchThreads,
    subagents,
    excerpts,
    sessions,
    session,
    selected,
  };
}
