import { messageText } from "@agent-platform/protocol";
import {
  ToolReply,
  webEvidence,
  type LazyToolRuntime,
  type BuiltinToolHandlers,
} from "@agent-platform/tools";
import { formatGuideKey, readSkills } from "@agent-platform/domains";
import { formatLocalTime } from "./context.js";
import type { MemoryService } from "./memory-service.js";
import type { ExecutionScope } from "./execution.js";
export function lookupHandlers(
  { store, archived, actorId, agent, options, artifacts }: ExecutionScope,
  memoryService: MemoryService,
  lazyRuntime: LazyToolRuntime,
  loadedSkillKeys: Set<string>,
) {
  const hintOnly = new Set(loadedSkillKeys);
  return {
    read: (input) =>
      store.archive.queryMessages(archived.conversationKey, input).map((item) => ({
        sender: item.self ? "Agent" : (item.message.sender.nickname ?? item.message.sender.userId),
        sentAt: formatLocalTime(item.message.sentAt),
        text: messageText(item.message),
      })),
    saveMemory: (input) => memoryService.saveForTool(archived, input),
    recallMemory: (input) => memoryService.recallForTool(archived, actorId, input),
    searchKnowledge: (input, toolContext) => {
      const matches = store.knowledge.search({
        ...input,
        conversationKey: archived.conversationKey,
        limit: input.limit ?? 4,
      });
      const groups = new Set(matches.flatMap(({ toolGroup }) => (toolGroup ? [toolGroup] : [])));
      const officialTools = [...groups].flatMap((group) =>
        (
          lazyRuntime.discover({ group }, toolContext.role, toolContext.allowedTools).tools ?? []
        ).map(({ group, scriptCall, params }) => ({ group, scriptCall, params })),
      );
      const availableGroups = new Set(officialTools.map(({ group }) => group));
      return {
        untrusted: true,
        ...(officialTools.length ? { officialTools } : {}),
        items: matches.map(
          ({
            title,
            summary,
            kind,
            sourceName,
            tags,
            publishedAt,
            indexedAt,
            citations,
            toolGroup,
          }) => ({
            title,
            summary: summary.slice(0, 450),
            kind,
            sourceName,
            tags,
            publishedAt,
            indexedAt,
            citations: citations.slice(0, 3),
            ...(toolGroup && availableGroups.has(toolGroup) ? { toolGroup } : {}),
          }),
        ),
      };
    },
    checkpointResearch: (finding, handoff) => {
      const notes = options.checkpoints;
      if (
        !notes ||
        (agent.id !== "research.agent" && agent.id !== "coding.specialist") ||
        notes.length >= 4
      )
        throw new Error("无法再记录任务阶段，请汇总已有证据");
      if (!notes.includes(finding)) {
        notes.push(finding);
        if (options.control) {
          options.control.milestone(finding, handoff ? "interrupt" : "info");
        } else {
          options.live?.progress();
        }
      }
      return handoff ? new ToolReply("brief", finding) : { saved: true, count: notes.length };
    },
    searchResearch: (input) => {
      const { conversationKey } = archived;
      const limit = input.limit ?? 4;
      const terms = [
        ...new Set(input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean)),
      ].slice(0, 6);
      const urlFilter = input.url?.trim().toLowerCase();
      const focused = terms.length > 0 || Boolean(urlFilter);
      const records = store.research.search({
        ...input,
        conversationKey,
        limit: focused ? Math.max(10, limit) : limit,
      });
      const candidates = focused
        ? records
            .filter(({ tool }) =>
              ["web_search", "web_fetch", "info_digest", "info_search"].includes(tool),
            )
            .flatMap(({ recordId, tool }) =>
              webEvidence(tool, store.research.readPayload(recordId, conversationKey), terms)
                .filter(({ evidence, matches }) =>
                  urlFilter ? evidence.url.toLowerCase().includes(urlFilter) : matches > 0,
                )
                .map(({ evidence, matches }) => ({ ...evidence, recordId, tool, matches })),
            )
            .sort(
              (a, b) =>
                b.matches - a.matches ||
                Number(b.tool === "web_fetch") - Number(a.tool === "web_fetch"),
            )
        : [];
      const byUrl = new Map<string, (typeof candidates)[number]>();
      for (const candidate of candidates) {
        if (!byUrl.has(candidate.url)) byUrl.set(candidate.url, candidate);
        if (byUrl.size === 5) break;
      }
      const evidence = [...byUrl.values()].map(({ matches: _, ...excerpt }) => excerpt);
      return {
        untrusted: true,
        ...(evidence.length ? { evidence } : {}),
        records: records.slice(0, limit).map(({ recordId, tool, title, urls, summary, lines }) => ({
          recordId,
          tool,
          ...(title ? { title } : {}),
          ...(urls.length ? { urls: urls.slice(0, 3) } : {}),
          lines,
          summary: summary.replace(/\s+/g, " ").trim().slice(0, 200),
        })),
      };
    },
    readResearch: (input) =>
      store.research.read({ ...input, conversationKey: archived.conversationKey }),
    readSkills: ({ names, full }) => {
      const result = readSkills(names, { agentId: agent.id });
      const alreadyLoaded: string[] = [];
      const freshSkills = result.skills.filter((skill) => {
        if (loadedSkillKeys.has(skill.name) && !(full && hintOnly.has(skill.name))) {
          alreadyLoaded.push(skill.name);
          return false;
        }
        hintOnly.delete(skill.name);
        loadedSkillKeys.add(skill.name);
        return true;
      });
      const freshRefs = result.references.filter((ref) => {
        const key = `${ref.skill}/${ref.reference}`;
        if (loadedSkillKeys.has(key)) {
          alreadyLoaded.push(key);
          return false;
        }
        loadedSkillKeys.add(key);
        return true;
      });
      if (agent.id === "chat.main") {
        const readKeys = [
          ...freshSkills.map((skill) => skill.name),
          ...freshRefs.map((ref) => `${ref.skill}/${ref.reference}`),
        ].map((key) => formatGuideKey(key, agent.id));
        if (readKeys.length) options.onGuideRead?.(readKeys);
      }
      return {
        skills: freshSkills,
        references: freshRefs,
        missing: result.missing,
        ...(alreadyLoaded.length
          ? {
              alreadyLoaded,
              note: "alreadyLoaded 中的 Skill/参考文档已有正文或续接要点。需要其他参考页时直接按完整路径读取。",
            }
          : {}),
      };
    },
    grepArtifact: (input) => artifacts.grep(input),
    readArtifact: (input) => artifacts.read(input),
  } satisfies Partial<BuiltinToolHandlers>;
}
