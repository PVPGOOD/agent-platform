import {
  ToolArtifactStore,
  ToolPolicyError,
  ToolRegistry,
  type BuiltinToolHandlers,
  type RawToolArtifact,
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
import { MemoryService } from "./memory-service.js";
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

export function subagentToolCatalog(
  definition: AgentDefinition,
  policy: ReturnType<typeof delegationTemplates>[number]["policy"],
  catalog: readonly ToolCatalogEntry[],
): ToolCatalogEntry[] {
  const allowedWrites = new Set(policy.allowWriteTools ?? []);
  return catalog.filter((entry) => {
    const { category, name, risk, sideEffects } = entry.contract;
    if (category === "platform") return false;
    if (category === "builtin" && !definition.allowedTools.includes(name)) return false;
    if (
      entry.assigned &&
      policy.allowedToolCategories &&
      category &&
      category !== "builtin" &&
      !policy.allowedToolCategories.includes(category as "research" | "sandbox" | "external")
    )
      return false;
    if (!allowedWrites.has(name) && (risk !== "read" || sideEffects)) return false;
    return definition.allowedTools.includes(name) || Boolean(entry.assigned);
  });
}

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
  const runResearchUrls = new Set<string>();
  const runResearchQueries = new Set<string>();
  const runResearchRecords: { recordId: string; tool: string; query: string; urls: string[] }[] =
    [];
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
  const usageMeta = {
    conversationKey: archived.conversationKey,
    connectorId: archived.connectorId,
    platform: archived.message.conversation.platform,
    source: "runtime",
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
  const memoryService = new MemoryService(store);
  const handlers: BuiltinToolHandlers = {
    read: (input) =>
      store.archive.queryMessages(archived.conversationKey, input).map((item) => ({
        messageId: item.message.messageId,
        sender: item.message.sender,
        self: item.self,
        text: messageText(item.message),
        sentAt: item.message.sentAt,
      })),
    saveMemory: (input) => memoryService.saveForTool(archived, input),
    recallMemory: (input) => memoryService.recallForTool(archived, actorId, input),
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
      const childCatalog = subagentToolCatalog(
        definition,
        policy,
        options.catalogFor(definition.id),
      );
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
      // Deduplicate near-identical tasks within the same dispatch batch so sibling workers never repeat work.
      const uniqueTasks: string[] = [];
      const seenTaskNorm = new Set<string>();
      for (const rawTask of tasks) {
        const norm = rawTask.replace(/\s+/g, " ").trim().toLowerCase();
        if (!norm || seenTaskNorm.has(norm)) continue;
        seenTaskNorm.add(norm);
        uniqueTasks.push(rawTask);
      }
      const effectiveTasks = uniqueTasks.length ? uniqueTasks : tasks.slice(0, 1);
      const subagentMemoryCard = memoryService.buildSubagentCard(archived, name, effectiveTasks);
      const priorResearchSnapshot =
        name === "research"
          ? (() => {
              const recent = store.research
                .search({ conversationKey: archived.conversationKey, limit: 12 })
                .filter(
                  (rec) =>
                    rec.urls.some((u) => runResearchUrls.has(u)) ||
                    runResearchRecords.some((r) => r.recordId === rec.recordId),
                );
              const merged = recent.length ? recent : runResearchRecords;
              if (!merged.length && !runResearchQueries.size) return null;
              return {
                queries: [...runResearchQueries].slice(-12),
                urls: [...runResearchUrls].slice(-16),
                records: merged.slice(-8).map((r) => ({
                  recordId: r.recordId,
                  tool: r.tool,
                  query: r.query.slice(0, 120),
                  urls: r.urls.slice(0, 3),
                })),
              };
            })()
          : null;
      const childContextFor = (taskIndex: number) => () => {
        const base: Record<string, unknown> = {
          ...(subagentMemoryCard ? { userMemory: subagentMemoryCard } : {}),
        };
        if (name === "research") {
          const siblings = effectiveTasks
            .filter((_, idx) => idx !== taskIndex)
            .map((t) => t.replace(/\s+/g, " ").trim().slice(0, 180));
          if (siblings.length > 0 || priorResearchSnapshot) {
            base.researchScope = {
              workerIndex: taskIndex + 1,
              totalWorkers: effectiveTasks.length,
              ...(siblings.length ? { siblingTasks: siblings } : {}),
              ...(priorResearchSnapshot ? { alreadyCovered: priorResearchSnapshot } : {}),
              rule: "严格只调研你认领的专属维度或渠道，绝不重复搜索 alreadyCovered 或 siblingTasks 已覆盖的相同主题/URL；如需参考已落盘详情请用 research_read。",
            };
          }
        }
        if (policy.requiredToolCategory === "sandbox") {
          const role = context.role;
          base.messageSource = messageSource(archived);
          base.actor = { role };
          base.commandExecution = defaultCommand
            ? {
                tool: defaultCommand.name,
                requiredRole: defaultCommand.requiredRole,
                authorized: hasRole(role, defaultCommand.requiredRole),
              }
            : null;
          if (role !== toolContext.role) {
            base.actorRoleChanged = { previous: toolContext.role, current: role };
          }
        }
        return Object.keys(base).length ? JSON.stringify(base) : "";
      };
      const subagentSystemSkills = formatSystemSkillsForAgent(definition.id);
      const subagentSkillsIndex = formatSkillsIndexForAgent(definition.id);
      const maxCallsCeiling = definition.maxToolCalls ?? 30;
      const maxRoundsCeiling = definition.maxToolRounds ?? 10;
      const defaultCalls = Math.min(
        maxCallsCeiling,
        name === "research"
          ? effectiveTasks.length >= 2
            ? Math.max(6, Math.floor(16 / effectiveTasks.length))
            : 12
          : 18,
      );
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
          `本次子任务动态预算：约 ${calls} 次工具调用 / ${rounds} 轮（平台硬上限不可突破）。多跳关联检索围绕核心实体与关键渠道递进核实，拿到确凿结论后及时收敛，不做同义词重复空转；明确清单类任务（多仓 API / 近期 diff）尽量并行拿齐；每轮后会收到剩余预算提示，临近上限时主动汇总已有实证并标注缺口，不要盲撞边界。`,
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
          count: effectiveTasks.length,
          maxToolCalls: effectiveToolCalls,
          maxToolRounds: effectiveToolRounds,
        }),
      );
      const runSingleTask = async (task: string, taskIndex: number) => {
        const contextGetter = childContextFor(taskIndex);
        try {
          return await runner.run(
            child,
            {
              input: task,
              get context() {
                return contextGetter();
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
                return contextGetter();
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
        Promise.allSettled(effectiveTasks.map((task, idx) => runSingleTask(task, idx))),
      );
      if (name === "research") {
        for (const task of effectiveTasks) {
          runResearchQueries.add(task.replace(/\s+/g, " ").trim().slice(0, 140));
        }
        for (const rec of store.research.search({
          conversationKey: archived.conversationKey,
          limit: 16,
        })) {
          if (rec.runId !== runId) continue;
          if (rec.query) runResearchQueries.add(rec.query.slice(0, 140));
          for (const u of rec.urls) runResearchUrls.add(u);
          if (!runResearchRecords.some((r) => r.recordId === rec.recordId)) {
            runResearchRecords.push({
              recordId: rec.recordId,
              tool: rec.tool,
              query: rec.query,
              urls: rec.urls,
            });
          }
        }
      }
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
    usageMeta,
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
        // Separate transient vision attachments & raw payloads so neither base64 nor unstripped raw HTML/JSON bloat SQLite or default context.
        let modelAttachments: unknown;
        let rawArtifact: RawToolArtifact | undefined;
        let cleanResult = result;
        if (
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          ("__modelAttachments" in result || "__rawArtifact" in result)
        ) {
          const obj = { ...(result as Record<string, unknown>) };
          if (Array.isArray(obj.__modelAttachments)) {
            modelAttachments = obj.__modelAttachments;
            delete obj.__modelAttachments;
          }
          if (
            obj.__rawArtifact &&
            typeof obj.__rawArtifact === "object" &&
            !Array.isArray(obj.__rawArtifact) &&
            typeof (obj.__rawArtifact as Record<string, unknown>).rawText === "string"
          ) {
            rawArtifact = obj.__rawArtifact as RawToolArtifact;
            delete obj.__rawArtifact;
          }
          cleanResult = obj;
        }
        const canOffload =
          call.name !== "agent_delegate" && agent.allowedTools.includes("artifact_read");
        if (rawArtifact && canOffload) {
          const rawMeta = artifacts.saveRaw(call.name, rawArtifact);
          trace(
            "tool.raw_archived",
            JSON.stringify({
              tool: call.name,
              rawArtifactId: rawMeta.artifactId,
              rawBytes: rawArtifact.rawBytes,
              lines: rawMeta.lines,
            }),
          );
          if (cleanResult && typeof cleanResult === "object" && !Array.isArray(cleanResult)) {
            cleanResult = {
              ...(cleanResult as Record<string, unknown>),
              rawArtifactId: rawMeta.artifactId,
              rawBytes: rawArtifact.rawBytes,
            };
          }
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
