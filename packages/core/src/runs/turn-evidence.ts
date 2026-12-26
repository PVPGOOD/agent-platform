import { restoreGuides } from "../agents/skill-reuse.js";
import type { Role } from "@agent-platform/protocol";
import {
  chatAgent,
  SYSTEM_SKILLS,
  formatGuideKey,
  isBuiltInDefaultPersona,
  readSkills,
  resolveCurrentGuideKey,
  skillsForAgent,
  type AgentDefinition,
} from "@agent-platform/domains";
import type { ModelRouter } from "@agent-platform/models";
import type { ArchivedMessage, PlatformStore, RunRecord } from "@agent-platform/store";
import { contextualMessageText, type partitionGroupHistory } from "../agents/context.js";
import { researchSession } from "../agents/research-session.js";
import { analyzeTurnIntent, type TurnIntentAnalysis, type TurnReference } from "./turn-intent.js";
import type { ExecuteOptions } from "./run-coordinator.js";
import type { TraceSink } from "../agents/runner.js";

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
export async function prepareTurnEvidence({
  archived,
  quoted,
  partitioned,
  botUserId,
  fullContext,
  store,
  run,
  execOptions,
  agent,
  recoveryReply,
  contextualInput,
  hasMedia,
  role,
  router,
  signal,
  trace,
}: {
  archived: ArchivedMessage;
  quoted: ArchivedMessage[];
  partitioned: ReturnType<typeof partitionGroupHistory>;
  botUserId: string;
  fullContext: string;
  store: PlatformStore;
  run: RunRecord;
  execOptions: ExecuteOptions | undefined;
  agent: AgentDefinition;
  recoveryReply: boolean;
  contextualInput: string;
  hasMedia: boolean;
  role: Role;
  router: ModelRouter;
  signal: AbortSignal;
  trace: TraceSink;
}) {
  const quotedIds = new Set(quoted.map(({ id }) => id));
  const toReference = (item: ArchivedMessage): TurnReference => ({
    source: quotedIds.has(item.id) ? "quote" : item.self ? "assistant" : "speaker",
    text: contextualMessageText(item.message, botUserId),
  });
  const recentReferences = [
    ...partitioned.direct
      .filter(({ id }) => !quotedIds.has(id))
      .slice(-5)
      .map((item) => ({ ...toReference(item), at: Date.parse(item.message.sentAt) })),
    ...partitioned.activeThread
      .slice(-3)
      .map(({ at, sentAt, role, text }): TurnReference & { at: number } => ({
        at: Date.parse(sentAt ?? at),
        source: role === "assistant" ? "assistant" : "speaker",
        text,
      })),
  ].sort((a, b) => b.at - a.at);
  const references = [...quoted.map(toReference), ...recentReferences]
    .map(({ source, text }) => ({ source, text: text.trim().slice(0, 480) }))
    .filter(({ text }) => text)
    .slice(0, 6);
  const parsedContext = JSON.parse(fullContext) as {
    memory?: { scope?: string; activation?: string; slot?: string; content?: string }[];
    memoryIndex?: { slot: string; tags: string[] }[];
  };
  const userHabits = (parsedContext.memory ?? [])
    .filter((item) => item.scope === "speaker" && item.activation === "global" && item.content)
    .slice(0, 6)
    .map((item) => `[${item.slot ?? "习惯"}] ${item.content!.slice(0, 140)}`);
  const memoryHints = (parsedContext.memoryIndex ?? []).map(({ slot, tags }) => ({
    slot,
    tags,
  }));
  const skillHints = skillsForAgent(chatAgent.id).map(({ name, whenToUse }) => ({
    name,
    description: whenToUse,
  }));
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
    !recoveryReply && agent.allowedTools.includes("agent_delegate")
      ? store.runs.recentDeliveredResearch(archived, run.actorId, quotedResearchRun)
      : [];
  const researchThreadHints = researchThreads.map(({ id, messageId, createdAt }) => {
    const original = store.archive.messageById(archived.conversationKey, messageId);
    return {
      id,
      askedAt: createdAt,
      question: original ? contextualMessageText(original.message, botUserId).slice(0, 200) : "",
      ...(id === quotedResearchRun ? { quoted: true as const } : {}),
    };
  });
  const pendingTurnIntent =
    !recoveryReply &&
    !hasMedia &&
    !execOptions?.followUpHint &&
    contextualInput.length > 0 &&
    archived.message.segments.every(
      ({ type }) => type === "text" || type === "mention" || type === "quote",
    )
      ? analyzeTurnIntent(
          router,
          {
            text: contextualInput,
            references,
            userHabits,
            memoryIndex: memoryHints,
            availableSkills: skillHints,
            ...(usesPersonaPages(agent) ? { personaScenes: getPersonaScenes() } : {}),
            researchThreads: researchThreadHints.map(({ question, quoted }) => ({
              question,
              ...(quoted ? { quoted } : {}),
            })),
          },
          signal,
          (event) => store.usage.record({ ...event, runId: run.id }),
          {
            conversationKey: archived.conversationKey,
            connectorId: archived.connectorId,
            platform: archived.message.conversation.platform,
            source: "turn.router",
          },
        )
      : null;
  let turnIntent: TurnIntentAnalysis | undefined =
    (pendingTurnIntent ? await pendingTurnIntent : null) ?? undefined;
  const keys = new Set<string>();
  const recent =
    agent.allowedTools.includes("skills_read") && !recoveryReply
      ? store.runs
          .recentGuides(run, role)
          .flatMap((raw) => {
            const resolved = resolveCurrentGuideKey(raw, agent.id);
            return resolved ? [resolved] : [];
          })
          .filter(
            (key) =>
              turnIntent?.relation !== "new_topic" ||
              key.startsWith("system_persona_core/") ||
              turnIntent.suggestedSkills?.includes(key),
          )
      : [];
  const resume = restoreGuides(agent.id, keys, [], recent);
  const recentLoaded = new Set(recent);
  const recentPersonaRefs = usesPersonaPages(agent)
    ? recent.filter((key) => key.startsWith("system_persona_core/"))
    : [];
  const recentTopSkills = recent.filter(
    (key) => !key.startsWith("system_persona_core/") && !key.includes("/") && !keys.has(key),
  );
  for (const key of recent) {
    keys.add(key);
  }
  const page =
    !recoveryReply && !execOptions?.followUpHint
      ? turnPersonaPage(agent, turnIntent?.personaScene)
      : undefined;
  if (page) {
    keys.add(page.key);
    run.guideReads = {
      role,
      names: [...new Set([...(run.guideReads?.names ?? []), formatGuideKey(page.key, agent.id)])],
    };
    trace("persona.reference", page.key);
  }
  const recentPersonaNote =
    !page && recentPersonaRefs.length > 0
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
    !page &&
    !recentPersonaRefs.length &&
    !recoveryReply &&
    !execOptions?.followUpHint &&
    usesPersonaPages(agent) &&
    turnIntent?.personaScene !== "plain"
      ? "请根据上下文自行选择语感页，用 skills_read 读取 system_persona_core/页名.md。严格格式或不适用时略过。可选页 " +
        getPersonaScenes().join("，")
      : undefined;
  const mainGuides = {
    keys,
    tail:
      [
        resume,
        recentSkillNote,
        recentPersonaNote,
        fallback,
        page && "语感参考，服从本轮要求，不照搬示例。\n" + page.content,
      ]
        .filter(Boolean)
        .join("\n") || undefined,
  };
  if (turnIntent?.suggestedSkills?.length && (keys.size || recentLoaded.size)) {
    turnIntent = {
      ...turnIntent,
      suggestedSkills: turnIntent.suggestedSkills.filter(
        (key) => !keys.has(key) && !recentLoaded.has(key),
      ),
    };
  }
  if (turnIntent) {
    trace(
      "turn.intent",
      JSON.stringify({
        relation: turnIntent.relation,
        confidence: turnIntent.confidence,
        ...(turnIntent.personaScene ? { personaScene: turnIntent.personaScene } : {}),
        ...(researchThreads.length ? { researchCandidates: researchThreads.length } : {}),
        ...(turnIntent.researchThreadIndex !== undefined
          ? { researchThread: turnIntent.researchThreadIndex }
          : {}),
        ...(turnIntent.suggestedSkills?.length ? { skills: turnIntent.suggestedSkills } : {}),
        ...(turnIntent.memorySlots?.length ? { memorySlots: turnIntent.memorySlots } : {}),
      }),
    );
  }

  const visibleResearchThreads = turnIntent?.relation === "new_topic" ? [] : researchThreadHints;
  const match =
    turnIntent?.researchThreadIndex === undefined
      ? visibleResearchThreads.findIndex((thread) => thread.quoted)
      : turnIntent.researchThreadIndex;
  const selectedResearch = visibleResearchThreads.length ? researchThreads[match] : undefined;
  const reuseAllowed =
    !recoveryReply &&
    agent.allowedTools.includes("agent_delegate") &&
    turnIntent?.relation !== "new_topic";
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
    (s) =>
      s.template === "research" &&
      s.runId === (execOptions?.selectionRunId ?? selectedResearch?.id),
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
    turnIntent,
    visibleResearchThreads,
    subagents,
    excerpts,
    sessions,
    session,
    selected,
  };
}
