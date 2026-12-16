import {
  ToolArtifactStore,
  ToolPolicyError,
  ToolRegistry,
  type BuiltinToolHandlers,
  type ToolCatalogEntry,
  type ToolContext,
} from "@agent-platform/tools";
import {
  delegationTemplates,
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  guardAgent,
  readSkills,
  subagentPolicy,
  type AgentDefinition,
} from "@agent-platform/domains";
import { hasRole, messageText, now } from "@agent-platform/protocol";
import type { ArchivedMessage, ExecutionNode, PlatformStore } from "@agent-platform/store";
import { z } from "zod";
import { formatLocalTime, messageSource } from "./context.js";
import {
  AgentRunner,
  ExecutionBudgetError,
  type ExecutionEnvironment,
  type ExecutionLedger,
  type TraceSink,
} from "./runner.js";

const guardVerdict = z.strictObject({ allow: z.boolean() });

interface ExecutionOptions {
  guardEnabled: boolean;
  catalogFor(id: string): readonly ToolCatalogEntry[];
  configure(definition: AgentDefinition): AgentDefinition;
  background<T>(work: () => Promise<T>): Promise<T>;
}

const MAX_SUBAGENT_RETURN_CHARS = 12_000;

function sanitizeToolError(error: unknown): string {
  if (error instanceof ToolPolicyError || error instanceof ExecutionBudgetError) {
    return error.message;
  }
  if (error instanceof z.ZodError) {
    const summary = error.issues
      .slice(0, 2)
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    return `工具参数校验失败：${summary}`.slice(0, 200);
  }
  if (error instanceof Error) {
    const raw = error.message ?? "";
    const code = (error as { code?: unknown }).code;
    if (
      (code === "ENOENT" && /docker/i.test(raw)) ||
      /spawn\s+docker\s+ENOENT|docker.*not\s+found|cannot connect to the docker daemon/i.test(raw)
    ) {
      return "容器沙箱不可用：宿主机未安装或未启动 Docker，请勿重复尝试沙箱命令并如实告知用户";
    }
    if (/timed?\s*out|ETIMEDOUT|AbortError|timeout/i.test(raw)) {
      return "工具请求超时，请更换来源、缩小范围或如实记录缺口";
    }
    const httpMatch = /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*(4\d\d|5\d\d)\b/i.exec(raw);
    if (httpMatch) {
      return `远端接口返回 HTTP ${httpMatch[1]}，请改用其他来源或跳过该目标`;
    }
    if (
      /未找到|找不到|不存在|无效的|沙箱|路径|分支|不能包含|不支持|上限|截断|jsonPath|artifactId|recordId|Division by zero|Non-finite/i.test(
        raw,
      )
    ) {
      return raw
        .replace(/(?:Bearer|token|key|secret|password)\s*[:=]?\s*\S+/gi, "[REDACTED]")
        .replace(/https?:\/\/[^/\s]+@[^\s]+/gi, "[REDACTED_URL]")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 180);
    }
  }
  return "工具参数不合法或执行失败";
}

function clampSubagentOutput(output: string): string {
  if (output.length <= MAX_SUBAGENT_RETURN_CHARS) return output;
  const head = output.slice(0, MAX_SUBAGENT_RETURN_CHARS - 600);
  const tail = output.slice(-450);
  return `${head}\n...(子任务报告过长已裁剪，如需原始细节请调用 research_search / research_read 回查本地落盘记录)...\n${tail}`;
}

function shouldArchiveResearchTool(
  agentId: string,
  toolName: string,
  catalog: readonly ToolCatalogEntry[],
): boolean {
  const entry = catalog.find((item) => item.contract.name === toolName);
  if (!entry) return false;
  if (entry.contract.archiveResult === true) return true;
  if (entry.contract.archiveResult === false) return false;
  return Boolean(entry.assigned && subagentPolicy(agentId)?.archiveAssignedResults);
}

let lastArtifactPruneAt = 0;

export function createExecution(
  store: PlatformStore,
  runner: AgentRunner,
  archived: ArchivedMessage,
  runId: string,
  actorId: string,
  signal: AbortSignal,
  trace: TraceSink,
  agent: AgentDefinition,
  catalog: readonly ToolCatalogEntry[],
  options: ExecutionOptions,
  parent?: { ledger: ExecutionLedger; id: string | null; artifacts?: ToolArtifactStore },
): ExecutionEnvironment {
  const artifacts = parent?.artifacts ?? new ToolArtifactStore(runId);
  if (!parent && Date.now() - lastArtifactPruneAt > 60 * 60 * 1000) {
    lastArtifactPruneAt = Date.now();
    ToolArtifactStore.pruneExpired(artifacts.baseDir);
  }
  const ledger: ExecutionLedger = parent?.ledger ?? {
    modelCalls: 0,
    toolCalls: 0,
    outputTokens: 0,
    maxModelCalls: 80,
    maxToolCalls: 160,
    maxOutputTokens: Math.max(agent.budget.maxOutputTokens * 12, 120_000),
  };
  const save = (node: ExecutionNode) => store.executions.save(node);
  let execution: ExecutionEnvironment;
  const context: ToolContext = {
    actorId,
    get role() {
      return store.settings.roleFor(actorId);
    },
    conversationId: archived.conversationKey,
    runId,
    allowedTools: agent.allowedTools,
    signal,
  };
  const registry = new ToolRegistry(
    (entry) => store.settings.audit("tool.call", entry),
    async (contract, params, toolContext) => {
      const { validateOutput: _, ...guardExecution } = execution;
      const result = await runner.run(
        options.configure(guardAgent),
        {
          input: JSON.stringify({ contract, params, actorId, role: toolContext.role }),
          context: "",
          signal: toolContext.signal,
          execution: {
            ...guardExecution,
            parentId: toolContext.traceParentId ?? null,
            depth: execution.depth + 1,
            tools: [],
          },
        },
        trace,
      );
      try {
        return guardVerdict.parse(JSON.parse(result.output)).allow;
      } catch (error) {
        throw new ToolPolicyError("Guard invalid response: 守卫未返回有效的审核结果", {
          cause: error,
        });
      }
    },
    options.guardEnabled,
  );
  const handlers: BuiltinToolHandlers = {
    read: (input) =>
      store.archive.queryMessages(archived.conversationKey, input).map((item) => ({
        messageId: item.message.messageId,
        sender: item.message.sender,
        self: item.self,
        text: messageText(item.message),
        sentAt: item.message.sentAt,
      })),
    saveMemory: (input) => {
      const saved = store.memory.capture(archived, input.kind, input.slot, input.content, [
        archived.id,
      ]);
      return {
        saved,
        scope: input.scope,
        kind: input.kind,
        slot: input.slot,
        content: input.content,
        evidenceId: archived.id,
      };
    },
    recallMemory: (input) => {
      const limit = input.limit ?? 10;
      const excludePrivateOther = archived.message.conversation.kind !== "private";
      const rawMemories = store.memory.search(
        archived.conversationKey,
        actorId,
        input.query,
        limit,
        excludePrivateOther,
        {
          kind: input.kind,
          speaker: input.speaker,
          date: input.date,
          startDate: input.startDate,
          endDate: input.endDate,
        },
      );
      const memories = rawMemories.map(
        ({ id, subject, kind, slot, content, revision, validFrom, evidenceId, evidenceIds }) => ({
          id,
          scope: subject === "group" ? "group" : "member",
          kind,
          slot,
          content,
          repeatCount: revision,
          validFrom,
          evidenceId,
          evidenceIds,
        }),
      );
      const formatArchiveItem = (item: ArchivedMessage) => ({
        archiveId: item.id,
        messageId: item.message.messageId,
        sender: item.self ? "Agent" : (item.message.sender.nickname ?? item.message.sender.userId),
        sentAt: formatLocalTime(item.message.sentAt),
        text: messageText(item.message).slice(0, 600),
      });
      if (input.includeArchive === false) {
        return { memories, archive: [], linkedArchive: [] };
      }
      // Search full conversation archive (not just last 200 messages) using structured filters.
      const archive = store.archive
        .queryMessages(archived.conversationKey, {
          limit,
          order: "latest",
          query: input.query,
          sender: input.speaker,
          date: input.date,
          startDate: input.startDate,
          endDate: input.endDate,
        })
        .map(formatArchiveItem);

      // Re-read original archived messages linked to matched compact summaries / memory items.
      const linkedMap = new Map<string, ArchivedMessage>();
      for (const mem of rawMemories.slice(0, 4)) {
        if (mem.conversationId !== archived.conversationKey) continue;
        const ids = mem.evidenceIds.length
          ? mem.evidenceIds
          : mem.evidenceId
            ? [mem.evidenceId]
            : [];
        if (mem.kind === "summary" && ids.length >= 2) {
          for (const msg of store.archive.messagesBetween(
            archived.conversationKey,
            ids[0]!,
            ids.at(-1)!,
            16,
          )) {
            linkedMap.set(msg.id, msg);
          }
        } else if (ids.length) {
          for (const msg of store.archive.messagesByIds(archived.conversationKey, ids)) {
            linkedMap.set(msg.id, msg);
          }
        }
        if (linkedMap.size >= 24) break;
      }
      const archiveIds = new Set(archive.map((item) => item.archiveId));
      const linkedArchive = [...linkedMap.values()]
        .filter((msg) => !archiveIds.has(msg.id))
        .slice(0, 20)
        .map(formatArchiveItem);
      return { memories, archive, linkedArchive };
    },
    searchResearch: (input) => ({
      records: store.research
        .search({
          query: input.query,
          url: input.url,
          tool: input.tool,
          conversationKey: archived.conversationKey,
          limit: input.limit,
        })
        .map(({ recordId, tool, query, title, urls, summary, bytes, lines, createdAt }) => ({
          recordId,
          tool,
          query,
          title,
          urls,
          summary,
          bytes,
          lines,
          createdAt,
        })),
    }),
    readResearch: (input) =>
      store.research.read({ ...input, conversationKey: archived.conversationKey }),
    readSkills: ({ names }) => readSkills(names, { agentId: agent.id }),
    grepArtifact: (input) => artifacts.grep(input),
    readArtifact: (input) => artifacts.read(input),
    delegate: async (name, tasks, toolContext, requestedBudget) => {
      const template = delegationTemplates(agent.id).find((entry) => entry.template === name);
      if (parent || !template) throw new ToolPolicyError("Subagent template not authorized");
      const definition = options.configure(template.agent);
      const policy = template.policy;
      const allowedWrites = new Set(policy.allowWriteTools ?? []);
      const childCatalog = options.catalogFor(definition.id).filter((entry) => {
        if (entry.contract.category === "platform") return false;
        const isBuiltin = entry.contract.category === "builtin";
        if (isBuiltin && !definition.allowedTools.includes(entry.contract.name)) return false;
        if (
          entry.assigned &&
          policy.allowedToolCategories &&
          entry.contract.category &&
          entry.contract.category !== "builtin" &&
          !policy.allowedToolCategories.includes(
            entry.contract.category as "research" | "sandbox" | "external",
          )
        ) {
          return false;
        }
        const canWrite = allowedWrites.has(entry.contract.name);
        if (!canWrite && (entry.contract.risk !== "read" || entry.contract.sideEffects)) {
          return false;
        }
        return definition.allowedTools.includes(entry.contract.name) || Boolean(entry.assigned);
      });
      if (policy.requiresAssignedMcp && !childCatalog.some((entry) => entry.assigned)) {
        return {
          status: "unavailable",
          gap: policy.unavailableGap ?? `${definition.id} 尚未分配可用的外部只读工具`,
        };
      }
      if (
        policy.requiredToolCategory &&
        !childCatalog.some((entry) => entry.contract.category === policy.requiredToolCategory)
      ) {
        return {
          status: "unavailable",
          gap: policy.unavailableGap ?? `${definition.id} 缺少所需工具组`,
        };
      }
      const currentLocalTime = formatLocalTime(now());
      const defaultCommand = childCatalog.find((entry) => entry.defaultWorkspaceCommand)?.contract;
      const childContext = () => {
        if (policy.requiredToolCategory !== "sandbox") return "";
        const role = context.role;
        return JSON.stringify({
          messageSource: messageSource(archived),
          actor: { role },
          commandExecution: defaultCommand
            ? {
                tool: defaultCommand.name,
                requiredRole: defaultCommand.requiredRole,
                authorized: hasRole(role, defaultCommand.requiredRole),
              }
            : null,
          ...(role !== toolContext.role
            ? { actorRoleChanged: { previous: toolContext.role, current: role } }
            : {}),
        });
      };
      const subagentSystemSkills = formatSystemSkillsForAgent(definition.id);
      const subagentSkillsIndex = formatSkillsIndexForAgent(definition.id);
      const maxCallsCeiling = definition.maxToolCalls ?? 30;
      const maxRoundsCeiling = definition.maxToolRounds ?? 10;
      const defaultCalls = Math.min(maxCallsCeiling, name === "research" ? 14 : 18);
      const effectiveToolCalls = Math.min(
        maxCallsCeiling,
        Math.max(2, requestedBudget?.maxToolCalls ?? defaultCalls),
      );
      const defaultRounds = Math.min(
        maxRoundsCeiling,
        Math.max(3, Math.ceil(effectiveToolCalls / 2)),
      );
      const effectiveToolRounds = Math.min(
        maxRoundsCeiling,
        Math.max(1, requestedBudget?.maxToolRounds ?? defaultRounds),
      );
      const buildChildDefinition = (
        calls: number,
        rounds: number,
        retryNote?: string,
      ): AgentDefinition => ({
        ...definition,
        allowedTools: childCatalog.map((entry) => entry.contract.name),
        maxToolCalls: calls,
        maxToolRounds: rounds,
        instruction: [
          definition.instruction,
          ...(subagentSystemSkills ? [subagentSystemSkills] : []),
          ...(subagentSkillsIndex ? [subagentSkillsIndex] : []),
          `本次子任务动态预算：约 ${calls} 次工具调用 / ${rounds} 轮（平台硬上限不可突破）。易发散的开放网页检索请尽早收敛，明确清单类任务（多仓 API / 近期 diff）尽量并行拿齐；每轮后会收到剩余预算提示，临近上限时主动汇总已有实证并标注缺口，不要盲撞边界。`,
          ...(retryNote ? [retryNote] : []),
          `当前基准时间：${currentLocalTime}（Asia/Shanghai）。`,
        ].join("\n\n"),
        budget: {
          wallMs: Math.min(definition.budget.wallMs, Math.max(agent.budget.wallMs, 300_000)),
          maxOutputTokens: Math.min(
            definition.budget.maxOutputTokens,
            Math.max(agent.budget.maxOutputTokens, 16_384),
          ),
          maxOutputCharacters: Math.min(
            definition.budget.maxOutputCharacters,
            agent.budget.maxOutputCharacters,
          ),
        },
      });
      const child = buildChildDefinition(effectiveToolCalls, effectiveToolRounds);
      trace(
        "subagent.dispatch",
        JSON.stringify({
          template: name,
          count: tasks.length,
          maxToolCalls: effectiveToolCalls,
          maxToolRounds: effectiveToolRounds,
        }),
      );
      const runSingleTask = async (task: string) => {
        try {
          return await runner.run(
            child,
            {
              input: task,
              get context() {
                return childContext();
              },
              signal: toolContext.signal,
              execution: createExecution(
                store,
                runner,
                archived,
                runId,
                actorId,
                toolContext.signal,
                trace,
                child,
                childCatalog,
                options,
                { ledger, id: toolContext.traceParentId ?? null, artifacts },
              ),
            },
            trace,
          );
        } catch (firstError) {
          toolContext.signal.throwIfAborted();
          if (firstError instanceof ToolPolicyError) throw firstError;
          const remainingLedgerTools = Math.max(0, ledger.maxToolCalls - ledger.toolCalls);
          const remainingLedgerModels = Math.max(0, ledger.maxModelCalls - ledger.modelCalls);
          if (remainingLedgerModels < 2) throw firstError;
          // Progressive decaying-budget retry: halve budget and ask subagent to salvage/continue from already-archived evidence.
          const retryCalls = Math.min(
            remainingLedgerTools,
            Math.max(2, Math.floor(effectiveToolCalls * 0.5)),
          );
          const retryRounds = Math.max(1, Math.floor(effectiveToolRounds * 0.5));
          const reason = firstError instanceof Error ? firstError.message : "unknown error";
          trace(
            "subagent.retry_decayed",
            JSON.stringify({
              template: name,
              reason,
              retryCalls,
              retryRounds,
            }),
          );
          const retryChild = buildChildDefinition(
            retryCalls,
            retryRounds,
            `[续接重试提示] 上一次尝试中断（原因：${reason.slice(0, 120)}）。预算已递减为 ${retryCalls} 次工具调用 / ${retryRounds} 轮。请优先用 research_search / sandbox_status 复用已落盘的阶段性成果，不要重复已完成的查询，尽快收束并输出核心结论与缺口。`,
          );
          return await runner.run(
            retryChild,
            {
              input: task,
              get context() {
                return childContext();
              },
              signal: toolContext.signal,
              execution: createExecution(
                store,
                runner,
                archived,
                runId,
                actorId,
                toolContext.signal,
                trace,
                retryChild,
                childCatalog,
                options,
                { ledger, id: toolContext.traceParentId ?? null, artifacts },
              ),
            },
            trace,
          );
        }
      };
      const outcomes = await options.background(() =>
        Promise.allSettled(tasks.map((task) => runSingleTask(task))),
      );
      toolContext.signal.throwIfAborted();
      const ledgerExhausted =
        ledger.modelCalls >= ledger.maxModelCalls ||
        ledger.toolCalls >= ledger.maxToolCalls ||
        ledger.outputTokens >= ledger.maxOutputTokens;
      for (const outcome of outcomes) {
        if (
          outcome.status === "rejected" &&
          (outcome.reason instanceof ToolPolicyError ||
            (outcome.reason instanceof ExecutionBudgetError && ledgerExhausted))
        )
          throw outcome.reason;
      }
      return outcomes.map((outcome) =>
        outcome.status === "fulfilled"
          ? {
              agentId: child.id,
              status: "done",
              ...outcome.value,
              output: clampSubagentOutput(outcome.value.output),
            }
          : {
              agentId: child.id,
              status: "failed",
              gap:
                outcome.reason instanceof ExecutionBudgetError
                  ? outcome.reason.message
                  : "子任务未完成；没有可用结论",
            },
      );
    },
  };
  for (const entry of catalog) registry.register(entry.bind(handlers));
  execution = {
    runId,
    parentId: parent?.id ?? null,
    depth: parent ? 1 : 0,
    ledger,
    save,
    get tools() {
      return registry.definitions(context);
    },
    invoke: async (call, parentId, callSignal) => {
      const role = context.role;
      const node: ExecutionNode = {
        id: crypto.randomUUID(),
        runId,
        parentId,
        kind: call.name === "agent_delegate" ? "dispatch" : "tool",
        name: call.name,
        agentId: agent.id,
        state: "running",
        startedAt: now(),
        request: { callId: call.id, args: call.args, actorId, role },
      };
      const started = performance.now();
      save(node);
      trace("tool.start", call.name);
      try {
        const result = await registry.call(call.name, call.args, {
          ...context,
          role,
          signal: callSignal,
          traceParentId: node.id,
        });
        node.state = "done";
        // Separate transient vision attachments so base64 payloads are neither persisted in SQLite nor offloaded as text artifacts.
        let modelAttachments: unknown;
        let cleanResult = result;
        if (
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          "__modelAttachments" in result &&
          Array.isArray((result as Record<string, unknown>).__modelAttachments)
        ) {
          const { __modelAttachments, ...rest } = result as Record<string, unknown>;
          modelAttachments = __modelAttachments;
          cleanResult = rest;
        }
        let archivedRecordId: string | undefined;
        if (shouldArchiveResearchTool(agent.id, call.name, catalog)) {
          const record = store.research.record({
            conversationKey: archived.conversationKey,
            runId,
            tool: call.name,
            args: call.args,
            result: cleanResult,
          });
          archivedRecordId = record.recordId;
          trace(
            "research.archived",
            JSON.stringify({
              recordId: record.recordId,
              tool: call.name,
              bytes: record.bytes,
              urls: record.urls.slice(0, 5),
            }),
          );
        }
        const canOffload =
          call.name !== "agent_delegate" && agent.allowedTools.includes("artifact_read");
        const offloaded = canOffload ? artifacts.maybeOffload(call.name, cleanResult) : null;
        if (offloaded) {
          trace(
            "tool.offloaded",
            JSON.stringify({
              tool: call.name,
              artifactId: offloaded.artifactId,
              bytes: offloaded.bytes,
              lines: offloaded.lines,
            }),
          );
        }
        node.output = archivedRecordId
          ? { recordId: archivedRecordId, result: cleanResult }
          : cleanResult;
        const payload = offloaded ?? cleanResult;
        const wrapped = archivedRecordId
          ? { recordId: archivedRecordId, archivedLocally: true, result: payload }
          : payload;
        return modelAttachments
          ? { ...(wrapped as Record<string, unknown>), __modelAttachments: modelAttachments }
          : wrapped;
      } catch (error) {
        node.state = "failed";
        node.error = sanitizeToolError(error);
        if (error instanceof ToolPolicyError && error.code === "not_authorized") {
          const contract = catalog.find((entry) => entry.contract.name === call.name)?.contract;
          if (
            contract?.category === "sandbox" &&
            context.allowedTools.includes(call.name) &&
            !hasRole(role, contract.requiredRole)
          ) {
            node.error = `权限不足：工具 ${call.name} 需要平台角色 ${contract.requiredRole}，本次发起人的平台角色为 ${role}。`;
            return { status: "permission_denied", error: node.error };
          }
          return {
            status: "unavailable",
            error: `工具 ${call.name} 当前不可用或未对当前 Agent / 角色授权，已跳过。请改用已开放的工具、派发对应子 Agent，或如实说明无法执行。`,
          };
        }
        if (
          error instanceof ToolPolicyError ||
          error instanceof ExecutionBudgetError ||
          callSignal.aborted
        )
          throw error;
        return { error: node.error };
      } finally {
        node.endedAt = now();
        node.durationMs = Math.round(performance.now() - started);
        save(node);
        trace(
          "tool.end",
          JSON.stringify({ name: node.name, state: node.state, durationMs: node.durationMs }),
        );
      }
    },
  };
  return execution;
}
