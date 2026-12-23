import { WorkerBudget } from "./worker-budget.js";
import {
  LazyToolRuntime,
  ToolPolicyError,
  type BuiltinToolHandlers,
  type ToolContext,
} from "@agent-platform/tools";
import {
  delegationTemplates,
  readSkills,
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  type AgentDefinition,
} from "@agent-platform/domains";
import { hasRole, now } from "@agent-platform/protocol";
import type { SubagentSession } from "@agent-platform/store";
import { TaskEvidence } from "./task-evidence.js";
import { researchExcerpt } from "./research-session.js";
import { formatLocalTime, messageSource } from "./context.js";
import { ExecutionBudgetError, type AgentRunner } from "./runner.js";
import { clampSubagentOutput } from "./tool-pipeline.js";
import type { ExecutionScope } from "./execution.js";
import type { MemoryService } from "./memory-service.js";
import { WorkerControl } from "./live-run.js";

const planGuides = {
  direct: [],
  "single-search": [],
  news: ["news-briefing"],
  official: ["official-lookup"],
  papers: ["paper-evidence"],
  community: ["community-evidence"],
  archive: ["archive-inspection"],
  inventory: ["workspace-inventory"],
  assessment: ["repository-assessment"],
  repair: ["patch-verification", "workspace-verification"],
};
const inventoryTools = new Set([
  "sandbox_repo_topology",
  "tool_call",
  "tool_discover",
  "artifact_read",
  "artifact_grep",
]);

interface DispatcherContext extends ExecutionScope {
  runner: AgentRunner;
  sessions: Map<string, SubagentSession>;
  loadedSkillKeys: Set<string>;
  benchmarkSources: Set<string>;
  memoryService: MemoryService;
  nested: boolean;
  createExecution: typeof import("./execution.js").createExecution;
  subagentToolCatalog: typeof import("./execution.js").subagentToolCatalog;
}
export function createDispatcher({
  store,
  runner,
  archived,
  runId,
  actorId,
  trace,
  agent,
  options,
  context,
  ledger,
  artifacts,
  readCache,
  refTable,
  sessions,
  loadedSkillKeys,
  benchmarkSources,
  memoryService,
  nested,
  createExecution,
  subagentToolCatalog,
}: DispatcherContext) {
  const workerBudgets = new Map<string, WorkerBudget>();
  const researchSessions = new Set<string>();
  const runResearchUrls = new Set<string>();
  const runResearchQueries = new Set<string>();
  const runResearchRecords: { recordId: string; tool: string; query: string; urls: string[] }[] =
    [];

  return dispatch;
  async function dispatch(
    name: string,
    tasks: string[],
    toolContext: ToolContext,
    requestedBudget?: Parameters<BuiltinToolHandlers["delegate"]>[3],
    previous?: SubagentSession,
  ) {
    const template = delegationTemplates(agent.id).find((entry) => entry.template === name);
    if (nested || !template) throw new ToolPolicyError("Subagent template not authorized");
    if (name === "research" && options.attachmentOnly)
      return {
        status: "unavailable",
        gap: "用户指的是本地附件，不要对外搜索文件名。已落盘的文件交给 coding 处理；缺少文件时说明原因。",
      };
    const definition = options.configure(template.agent);
    const policy = template.policy;
    const priorBudget = previous && workerBudgets.get(previous.sessionId);
    if (priorBudget && !priorBudget.canRestart) {
      trace(
        name === "research" ? "research.budget_exhausted" : "coding.budget_exhausted",
        JSON.stringify({ sessionId: previous.sessionId, spent: priorBudget.spent }),
      );
      return {
        status: "budget_reached",
        sessionId: previous.sessionId,
        recordIds: previous.rounds[0]?.recordIds,
        gap: "该任务本轮已用完执行预算。直接用已有交接回答，缺口明确标注，不要重新派发。",
      };
    }
    // A resumed inspection can switch from listing a directory to opening an archive.
    const requestedPlan =
      name === "coding" &&
      requestedBudget?.plan === "inventory" &&
      tasks.some((task) => /解压|解包|包内文件|\b(?:unpack|extract|unzip)\b/i.test(task))
        ? "archive"
        : requestedBudget?.plan;
    const codingPlan =
      requestedPlan === "archive" ||
      requestedPlan === "inventory" ||
      requestedPlan === "repair" ||
      requestedPlan === "assessment";
    const plan = (name === "coding") === codingPlan ? requestedPlan : undefined;
    if (plan === "single-search") ledger.maxWebSearchAttempts = 1;
    if (
      name === "research" &&
      ledger.maxWebSearchAttempts !== undefined &&
      (ledger.webSearchAttempts ?? 0) >= ledger.maxWebSearchAttempts &&
      (previous || plan === "single-search")
    ) {
      return {
        status: "budget_reached",
        gap: "本轮搜索已尝试，失败也计次。直接交付，未核实就说明未知。",
      };
    }
    const depth =
      name === "research"
        ? (requestedBudget?.depth ??
          (plan === "single-search" || plan === "direct" || plan === "news" ? "quick" : "standard"))
        : undefined;
    const guides = plan ? readSkills(planGuides[plan], { agentId: definition.id }).skills : [];
    const allowed = subagentToolCatalog(definition, policy, options.catalogFor(definition.id));
    const configuredCatalog =
      plan === "inventory"
        ? allowed.filter(({ contract }) => inventoryTools.has(contract.name))
        : plan === "archive"
          ? allowed.filter(
              ({ contract }) =>
                inventoryTools.has(contract.name) ||
                ["sandbox_extract_archive", "sandbox_read_file"].includes(contract.name),
            )
          : allowed;
    if (policy.requiresAssignedMcp && !configuredCatalog.some((entry) => entry.assigned)) {
      return {
        status: "unavailable",
        gap: policy.unavailableGap ?? `${definition.id} 尚未分配可用的外部只读工具`,
      };
    }
    if (
      policy.requiredToolCategory &&
      !configuredCatalog.some((entry) => entry.contract.category === policy.requiredToolCategory)
    ) {
      return {
        status: "unavailable",
        gap: policy.unavailableGap ?? `${definition.id} 缺少所需工具组`,
      };
    }
    const currentLocalTime = formatLocalTime(now());
    const uniqueTasks: string[] = [];
    const seenTaskNorm = new Set<string>();
    for (const rawTask of tasks) {
      const norm = rawTask.replace(/\s+/g, " ").trim().toLowerCase();
      if (!norm || seenTaskNorm.has(norm)) continue;
      seenTaskNorm.add(norm);
      uniqueTasks.push(rawTask);
    }
    const effectiveTasks = uniqueTasks.length ? uniqueTasks : tasks.slice(0, 1);
    const resumed = previous
      ? {
          untrusted: true,
          rounds: previous.rounds.map((round, index) =>
            index === 0
              ? round
              : {
                  task: round.task,
                  recordIds: round.recordIds,
                  findings: round.findings.map((text) => researchExcerpt(text, 240)),
                },
          ),
        }
      : undefined;
    if (previous && name === "research") trace("research.continued", previous.sessionId);
    const taskState = effectiveTasks.map((task) => {
      const sessionId = previous?.sessionId ?? crypto.randomUUID();
      const checkpoints: string[] = [];
      const workerBudget = priorBudget ?? new WorkerBudget(definition.budget.softTotalTokens);
      if (!options.live?.question) {
        workerBudgets.set(sessionId, workerBudget);
        if (name === "research") researchSessions.add(sessionId);
      }
      const control = new WorkerControl(sessionId, task, checkpoints, toolContext.signal, () =>
        options.live?.progress(),
      );
      return {
        sessionId,
        workerBudget,
        workerSkills: new Set<string>(),
        resumeSkills: previous?.skillKeys ?? [],
        checkpoints,
        control,
        evidence: new TaskEvidence(task, loadedSkillKeys.has("model-benchmark")),
      };
    });
    const deep =
      name === "research" &&
      (depth === "deep" ||
        (requestedBudget?.maxToolRounds ?? 0) > 4 ||
        (requestedBudget?.maxToolCalls ?? 0) > 8);
    const defaultCommand = configuredCatalog.find(
      (entry) => entry.defaultWorkspaceCommand,
    )?.contract;
    const wrongExecTool =
      defaultCommand?.name === "sandbox_host_exec"
        ? "sandbox_exec"
        : defaultCommand?.name === "sandbox_exec"
          ? "sandbox_host_exec"
          : undefined;
    const childCatalog = (
      name === "coding" || deep
        ? configuredCatalog
        : configuredCatalog.filter((entry) => entry.contract.name !== "research_checkpoint")
    ).filter((entry) => entry.contract.name !== wrongExecTool);
    const childAllowedTools = childCatalog.map((entry) => entry.contract.name);
    const childLazyRuntime = new LazyToolRuntime(childCatalog);
    const subagentMemoryCard = memoryService.buildSubagentCard(archived, name, effectiveTasks);
    const priorResearchSnapshot =
      name === "research" && (!resumed || researchSessions.size > 1)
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
            const findings = store.executions
              .researchNotes(runId)
              .map((note) => note.finding)
              .filter(Boolean);
            return {
              ...(findings.length
                ? {
                    untrusted: true,
                    findings: [...new Set(findings)]
                      .slice(0, 4)
                      .map((text) => researchExcerpt(text, 400)),
                  }
                : {}),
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
      const currentRole = context.role;
      const availableTools = childLazyRuntime.summarizeVisibleGroups(
        currentRole,
        childAllowedTools,
      );
      const base: Record<string, unknown> = {
        ...(Object.keys(availableTools).length ? { availableTools } : {}),
        ...(subagentMemoryCard ? { userMemory: subagentMemoryCard } : {}),
        ...(resumed
          ? name === "research"
            ? { resumedResearch: resumed }
            : { resumedCoding: resumed }
          : {}),
        ...(taskState[taskIndex]?.checkpoints.length
          ? { savedFindings: taskState[taskIndex]!.checkpoints, untrusted: true }
          : {}),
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
        if (options.sandboxPaths?.length)
          base.sandboxAttachments = { untrusted: true, paths: options.sandboxPaths };
        if (childCatalog.some(({ contract }) => contract.name === "sandbox_extract_archive"))
          base.archiveExtraction = {
            tool: "sandbox_extract_archive",
            requiresCommand: false,
            ...(currentRole === "member" && !options.guardEnabled
              ? { blocked: "模型审核关闭，普通成员无法解压写入" }
              : {}),
          };
        base.messageSource = messageSource(archived);
        base.actor = { role: currentRole };
        base.commandExecution = defaultCommand
          ? {
              tool: defaultCommand.name,
              requiredRole: defaultCommand.requiredRole,
              authorized: hasRole(currentRole, defaultCommand.requiredRole),
            }
          : null;
        if (currentRole !== toolContext.role) {
          base.actorRoleChanged = { previous: toolContext.role, current: currentRole };
        }
      }
      return Object.keys(base).length ? JSON.stringify(base) : "";
    };
    const subagentSystemSkills = formatSystemSkillsForAgent(definition.id);
    const subagentSkillsIndex = formatSkillsIndexForAgent(definition.id);
    const maxCallsCeiling = definition.maxToolCalls ?? 30;
    const maxRoundsCeiling = definition.maxToolRounds ?? 10;
    const extraPass = name === "research" && !!priorBudget;
    const plannedCalls =
      depth === "quick"
        ? 4
        : depth === "deep"
          ? 12
          : plan === "inventory"
            ? 3
            : plan === "assessment"
              ? 8
              : 8;
    const defaultCalls = Math.min(
      maxCallsCeiling,
      plannedCalls,
      Math.floor(16 / effectiveTasks.length),
    );
    const effectiveToolCalls = Math.min(
      extraPass ? Math.min(maxCallsCeiling, 4) : maxCallsCeiling,
      Math.max(2, requestedBudget?.maxToolCalls ?? defaultCalls),
    );
    const defaultRounds = Math.min(
      maxRoundsCeiling,
      plan === "inventory" || depth === "quick"
        ? 2
        : Math.max(plan === "repair" ? 5 : 3, Math.ceil(effectiveToolCalls / 2)),
    );
    const effectiveToolRounds = Math.min(
      extraPass ? Math.min(maxRoundsCeiling, 2) : maxRoundsCeiling,
      Math.max(1, requestedBudget?.maxToolRounds ?? defaultRounds),
    );
    const canVerifyWeb =
      name === "research" &&
      ["web_search", "web_fetch"].every((tool) =>
        childCatalog.some(({ contract }) => contract.name === tool),
      );
    const searchLimit = (calls: number) =>
      Math.min(ledger.maxWebSearchAttempts ?? Infinity, Math.max(1, Math.floor(calls / 2)));
    const dispatchTail = (calls: number, rounds: number) =>
      [
        `本次子任务动态预算：约 ${calls} 次工具调用 / ${rounds} 轮（平台硬上限不可突破）。独立读取同轮并发；只返回命中行、数值和出处，勿打印整页或重复读取。所问要点均有依据就收尾，不必用满预算，缺口明确标注。`,
        ...(plan === "single-search"
          ? ["只做一次 web_search，失败也不补搜。只交付可确认的含义、可核对来源和未知项。"]
          : depth === "quick"
            ? ["快查：一次直达最合适的来源，有明确缺口才补一次。保留日期、可核对链接及限制。"]
            : depth === "deep"
              ? [
                  "深研：先界定范围，按独立证据并发。仅对关键冲突和缺口追查原文，记录范围与不确定性。",
                ]
              : []),
        ...guides.map(
          (guide) => `已加载 ${guide.name}，直接按以下指南执行，无需重复读取：\n${guide.content}`,
        ),
        ...(loadedSkillKeys.has("model-benchmark")
          ? [
              "优先同页同版的用户专项对照表，以具体测试名聚焦。交接完整表头、行、单位和档位，缺项标明。",
            ]
          : []),
        ...(name === "coding" && resumed
          ? [
              "复用 resumedCoding 中 git 的 cwd、HEAD 及 inspectedFiles，直接查尚缺的文件或 diff，不重扫已知仓库。",
            ]
          : []),
        ...(canVerifyWeb
          ? [
              `其中 web_search 最多 ${searchLimit(calls)} 次。指定 URL 直接读，近期综合速览优先一次 info_digest，官方文档、模型或状态先 knowledge_search。技术文档命中可用的 officialTools 时用其 scriptCall，否则读取命中的官网原页。预览不足先回读同次结果；证据足够就收尾。`,
            ]
          : []),
        ...(name === "research"
          ? [
              `交付目标约 ${extraPass ? 200 : deep ? 750 : resumed ? 280 : 400} tokens 以内，单项事实一行即可。仅给新增事实、对应出处和必要缺口，保留关键限定，不重述任务或已保存的发现。`,
              ...(resumed
                ? [
                    "先用 resumedResearch 的发现与原始记录，只查新增缺口。要求更新时重新核实最新来源。",
                  ]
                : []),
            ]
          : []),
        `当前基准时间：${currentLocalTime}（Asia/Shanghai）。`,
      ].join("\n\n");
    const buildChildDefinition = (calls: number, rounds: number): AgentDefinition => ({
      ...definition,
      allowedTools: childAllowedTools,
      maxToolCalls: calls,
      maxToolRounds: rounds,
      instruction: [
        definition.instruction,
        ...(subagentSystemSkills ? [subagentSystemSkills] : []),
        ...(subagentSkillsIndex ? [subagentSkillsIndex] : []),
      ].join("\n\n"),
      budget: {
        ...definition.budget,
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
    if (guides.length) {
      trace(
        "skill.inline",
        JSON.stringify({
          agent: definition.id,
          ...(plan ? { plan } : {}),
          guides: guides.map((g) => g.name),
        }),
      );
    }
    trace(
      previous ? "subagent.resume" : "subagent.dispatch",
      JSON.stringify({
        template: name,
        ...(plan ? { plan } : {}),
        ...(depth ? { depth } : {}),
        ...(guides.length ? { guides: guides.map((g) => g.name) } : {}),
        sessionIds: taskState.map((t) => t.sessionId),
        count: effectiveTasks.length,
        maxToolCalls: effectiveToolCalls,
        maxToolRounds: effectiveToolRounds,
      }),
    );
    const runSingleTask = async (task: string, taskIndex: number) => {
      const { control, workerBudget } = taskState[taskIndex]!;
      const contextGetter = childContextFor(taskIndex);
      const attempt = (child: AgentDefinition, calls: number, rounds: number, retry = false) => {
        const childLimits = canVerifyWeb
          ? new Map([["web_search", searchLimit(calls)]])
          : undefined;
        return runner.run(
          child,
          {
            input: task,
            ...(plan === "news" && depth === "quick" && !previous && !retry
              ? { shouldSummarize: () => taskState[taskIndex]!.evidence.digestReady }
              : {}),
            workerBudget,
            ...(previous ? { resumedFromRunId: previous.runId } : {}),
            get context() {
              return contextGetter();
            },
            volatileTail:
              dispatchTail(calls, rounds) +
              (retry ? "\n上次未完成，复用已落盘的成果，避免重复查询。" : ""),
            ...(childLimits ? { toolUseLimits: childLimits } : {}),
            signal: control.signal,
            ...control.hooks(),
            execution: createExecution(
              store,
              runner,
              archived,
              runId,
              actorId,
              control.signal,
              trace,
              child,
              childCatalog,
              { ...options, ...taskState[taskIndex]!, toolUseLimits: childLimits },
              { ledger, id: toolContext.traceParentId ?? null, artifacts, readCache, refTable },
            ),
          },
          trace,
        );
      };
      try {
        return await attempt(child, effectiveToolCalls, effectiveToolRounds);
      } catch (firstError) {
        control.signal.throwIfAborted();
        if (
          firstError instanceof ToolPolicyError ||
          options.live?.question ||
          !workerBudget.canRestart
        )
          throw firstError;
        const remainingLedgerTools = Math.max(0, ledger.maxToolCalls - ledger.toolCalls);
        const remainingLedgerModels = Math.max(0, ledger.maxModelCalls - ledger.modelCalls);
        if (remainingLedgerModels < 2) throw firstError;
        const retryCalls = Math.min(
          remainingLedgerTools,
          Math.max(2, Math.floor(effectiveToolCalls * 0.5)),
        );
        const retryRounds = Math.max(1, Math.floor(effectiveToolRounds * 0.5));
        const reason = firstError instanceof Error ? firstError.message : "unknown error";
        trace(
          "subagent.retry_decayed",
          JSON.stringify({ template: name, reason, retryCalls, retryRounds }),
        );
        return attempt(
          buildChildDefinition(retryCalls, retryRounds),
          retryCalls,
          retryRounds,
          true,
        );
      }
    };
    // Delivery runs alongside the worker. A failed progress update must not cancel research.
    const progress = requestedBudget?.progress;
    const notice =
      progress && options.live && toolContext.allowedTools.includes("send_message")
        ? options.live
            .send(refTable.expandText(progress))
            .catch(() => trace("delivery.progress_failed", "阶段消息投递失败"))
        : undefined;
    const outcomes = await Promise.allSettled(
      effectiveTasks.map(async (task, idx) => {
        const { control } = taskState[idx]!;
        options.live?.register(control);
        try {
          const result = await runSingleTask(task, idx);
          options.live?.completedWorker(control, result.output);
          return result;
        } finally {
          options.live?.remove(control);
        }
      }),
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
    await notice;
    toolContext.signal.throwIfAborted();
    const ledgerExhausted =
      ledger.modelCalls >= ledger.maxModelCalls ||
      ledger.toolCalls >= ledger.maxToolCalls ||
      ledger.outputTokens >= ledger.maxOutputTokens;
    for (const [index, outcome] of outcomes.entries()) {
      if (taskState[index]?.control.stopped) continue;
      if (
        outcome.status === "rejected" &&
        (outcome.reason instanceof ToolPolicyError ||
          (outcome.reason instanceof ExecutionBudgetError && ledgerExhausted))
      )
        throw outcome.reason;
    }
    return outcomes.map((outcome, idx) => {
      const { sessionId, checkpoints, evidence, control } = taskState[idx]!;
      const notes = checkpoints.filter(
        (finding) => outcome.status !== "fulfilled" || finding !== outcome.value.output,
      );
      const report = [
        ...(outcome.status === "fulfilled" ? [outcome.value.output] : []),
        ...notes,
      ].join("\n");
      const scope = evidence.handoff(refTable.expandText(report));
      const gaps = evidence.scoreGaps(report);
      if (scope.evidenceScope) Object.assign(scope.evidenceScope, gaps);
      const partial = {
        cost: control.context.snapshot(),
        ...scope,
        ...evidence.citationRefs((url) => {
          benchmarkSources.add(url);
          return refTable.citeUrl(url);
        }),
        ...(notes.length ? { findings: notes, untrusted: true } : {}),
      };

      if (control.stopped === "destroy") {
        if (previous) store.subagents.close(sessionId, archived.conversationKey, actorId);
        sessions.delete(sessionId);
        return { sessionId, status: "destroyed" };
      }
      if (!control.stopped && outcome.status !== "fulfilled") {
        return {
          agentId: child.id,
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
      const clamped =
        outcome.status === "fulfilled" ? clampSubagentOutput(outcome.value.output) : "";
      const usedRefs = refTable.extractUsedRefs(clamped);
      const round = {
        task: researchExcerpt(effectiveTasks[idx]!, 220),
        findings: [
          ...(clamped ? [researchExcerpt(refTable.expandText(clamped), 900)] : []),
          ...notes.slice(-3).map((n) => researchExcerpt(refTable.expandText(n), 300)),
        ],
        recordIds: [...evidence.records].slice(-8),
        ...scope,
      };
      const session: SubagentSession = {
        sessionId,
        role: toolContext.role,
        template: name,
        runId,
        skillKeys: [
          ...new Set([...taskState[idx]!.workerSkills, ...guides.map((g) => g.name)]),
        ].slice(-12),
        rounds: [round, ...(previous?.rounds.slice(0, 2) ?? [])],
      };
      store.subagents.save(session, archived.conversationKey, actorId);
      sessions.set(sessionId, session);
      const presentationHint =
        plan === "assessment"
          ? "原样保留 output 中的 Markdown 表格与实测数字，不压成散点，不贴主观风险标签，不自行补算未定义的综合总分。"
          : undefined;
      trace(
        "subagent.handoff",
        JSON.stringify({
          agent: child.id,
          template: name,
          ...(plan ? { plan } : {}),
          sessionId,
          status: control.stopped ? (control.stopped === "pause" ? "paused" : "partial") : "done",
          outputChars: clamped.length,
        }),
      );
      if (control.stopped)
        return {
          sessionId,
          status: control.stopped === "pause" ? "paused" : "partial",
          ...partial,
          recordIds: round.recordIds,
          gap: "已停止取证，仅根据已获得的材料回答，不足请明确说明",
        };
      return {
        agentId: child.id,
        status: "done",
        sessionId,
        output: clamped,
        ...(presentationHint ? { presentation: presentationHint } : {}),
        ...partial,
        ...(usedRefs ? { refs: usedRefs } : {}),
      };
    });
  }
}
