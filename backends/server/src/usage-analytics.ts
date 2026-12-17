import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  computeDecodeDurationMs,
  type ModelView,
  type ProviderView,
  type UsageAgentItem,
  type UsageConversationItem,
  type UsageMetrics,
  type UsageModelItem,
  type UsageRange,
  type UsageRegressionReport,
  type UsageSummaryView,
} from "@agent-platform/api-contracts";
import { agentCatalog } from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";

interface Accumulator {
  callCount: number;
  measuredCalls: number;
  missingCalls: number;
  inputSum: number;
  outputSum: number;
  totalSum: number;
  hasInput: boolean;
  hasOutput: boolean;
  cachedSum: number;
  cacheReportedInputSum: number;
  cacheMeasuredCalls: number;
  missingCacheCalls: number;
  estimated: boolean;
  ttftSumMs: number;
  ttftCalls: number;
  speedOutputSum: number;
  speedDecodeMsSum: number;
}

function createAccumulator(): Accumulator {
  return {
    callCount: 0,
    measuredCalls: 0,
    missingCalls: 0,
    inputSum: 0,
    outputSum: 0,
    totalSum: 0,
    hasInput: false,
    hasOutput: false,
    cachedSum: 0,
    cacheReportedInputSum: 0,
    cacheMeasuredCalls: 0,
    missingCacheCalls: 0,
    estimated: false,
    ttftSumMs: 0,
    ttftCalls: 0,
    speedOutputSum: 0,
    speedDecodeMsSum: 0,
  };
}

function addCall(
  acc: Accumulator,
  call: {
    state?: string;
    input: number | null;
    output: number | null;
    cachedInput: number | null;
    estimated: boolean;
    ttftMs?: number | null;
    durationMs?: number | null;
    hasThinking?: boolean;
    ttftIncludesThinking?: boolean;
  },
): void {
  const hasInput = typeof call.input === "number" && Number.isFinite(call.input);
  const hasOutput = typeof call.output === "number" && Number.isFinite(call.output);
  const isDone = !call.state || call.state === "done";
  if (!isDone && !hasInput && !hasOutput) return;

  acc.callCount += 1;
  if (call.estimated) acc.estimated = true;
  if (hasInput) {
    acc.inputSum += Math.max(0, Math.round(call.input!));
    acc.hasInput = true;
  }
  if (hasOutput) {
    acc.outputSum += Math.max(0, Math.round(call.output!));
    acc.hasOutput = true;
  }
  if (hasInput && hasOutput) {
    acc.totalSum += Math.max(0, Math.round(call.input!)) + Math.max(0, Math.round(call.output!));
    acc.measuredCalls += 1;
  } else if (isDone) {
    acc.missingCalls += 1;
  }
  if (typeof call.cachedInput === "number" && Number.isFinite(call.cachedInput) && hasInput) {
    acc.cachedSum += Math.max(0, Math.round(call.cachedInput));
    acc.cacheReportedInputSum += Math.max(0, Math.round(call.input!));
    acc.cacheMeasuredCalls += 1;
  } else if (hasInput) {
    acc.missingCacheCalls += 1;
  }
  const ttft =
    typeof call.ttftMs === "number" && Number.isFinite(call.ttftMs) && call.ttftMs >= 0
      ? call.ttftMs
      : null;
  const dur =
    typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs > 0
      ? call.durationMs
      : null;
  if (ttft !== null) {
    acc.ttftSumMs += ttft;
    acc.ttftCalls += 1;
  }
  if (hasOutput && call.output! > 0 && dur !== null) {
    const out = Math.max(0, Math.round(call.output!));
    acc.speedOutputSum += out;
    acc.speedDecodeMsSum += computeDecodeDurationMs(dur, ttft, out, {
      ...(call.hasThinking !== undefined ? { hasThinking: call.hasThinking } : {}),
      ...(call.ttftIncludesThinking !== undefined
        ? { ttftIncludesThinking: call.ttftIncludesThinking }
        : {}),
    });
  }
}

function finalizeMetrics(acc: Accumulator): UsageMetrics {
  return {
    callCount: acc.callCount,
    totalTokens: acc.measuredCalls > 0 ? acc.totalSum : null,
    inputTokens: acc.hasInput ? acc.inputSum : null,
    outputTokens: acc.hasOutput ? acc.outputSum : null,
    cachedInputTokens: acc.cacheMeasuredCalls > 0 ? acc.cachedSum : null,
    cacheReportedInputTokens: acc.cacheMeasuredCalls > 0 ? acc.cacheReportedInputSum : null,
    missingCalls: acc.missingCalls,
    missingCacheCalls: acc.missingCacheCalls,
    estimated: acc.estimated,
    avgTtftMs: acc.ttftCalls > 0 ? Math.round(acc.ttftSumMs / acc.ttftCalls) : null,
    tokensPerSec:
      acc.speedOutputSum > 0 && acc.speedDecodeMsSum > 0
        ? Number((acc.speedOutputSum / (acc.speedDecodeMsSum / 1000)).toFixed(1))
        : null,
  };
}

function rangeSinceIso(range: UsageRange, nowMs: number): string | undefined {
  const hours: Record<Exclude<UsageRange, "all">, number> = {
    "24h": 24,
    "7d": 24 * 7,
    "30d": 24 * 30,
  };
  if (range === "all") return undefined;
  return new Date(nowMs - hours[range] * 3_600_000).toISOString();
}

const knownAgentIdSet = new Set<string>(agentCatalog.map((entry) => entry.agent.id));
const subagentIdSet = new Set<string>(
  agentCatalog.filter((entry) => entry.kind === "subagent").map((entry) => entry.agent.id),
);

function isSubagentId(agentId: string): boolean {
  return subagentIdSet.has(agentId);
}

interface RawRegressionModelCall {
  agentId?: unknown;
  providerId?: unknown;
  modelId?: unknown;
  remoteModelId?: unknown;
  state?: unknown;
  simulated?: unknown;
  ttftMs?: unknown;
  durationMs?: unknown;
  usage?: {
    input?: unknown;
    output?: unknown;
    cachedInput?: unknown;
    estimated?: unknown;
  };
}

interface RawRegressionScenario {
  passed?: unknown;
  metrics?: {
    modelCalls?: unknown;
  };
}

interface RawRegressionFile {
  createdAt?: unknown;
  binding?: { remoteModelId?: unknown; modelId?: unknown; providerId?: unknown };
  results?: unknown;
}

export function buildUsageSummary(
  store: PlatformStore,
  mainAgentId: string,
  regressionDir: string | undefined,
  range: UsageRange = "all",
  catalog?: { providers: readonly ProviderView[]; models: readonly ModelView[] },
): UsageSummaryView {
  const nowDate = new Date();
  const sinceIso = rangeSinceIso(range, nowDate.getTime());

  const providerById = new Map((catalog?.providers ?? []).map((p) => [p.id, p] as const));
  const modelById = new Map((catalog?.models ?? []).map((m) => [m.id, m] as const));
  const modelByRemote = new Map<string, ModelView>();
  for (const model of catalog?.models ?? []) {
    if (!modelByRemote.has(model.remoteModelId)) modelByRemote.set(model.remoteModelId, model);
  }

  const resolveModelMeta = (input: {
    providerId?: string | null;
    modelId?: string | null;
    remoteModelId?: string | null;
    simulated?: boolean;
  }) => {
    const model =
      (input.modelId ? modelById.get(input.modelId) : undefined) ??
      (input.remoteModelId ? modelByRemote.get(input.remoteModelId) : undefined);
    const providerId =
      input.providerId || model?.connectionId || (input.simulated ? "mock" : "unknown");
    const provider = providerById.get(providerId);
    const remoteModelId = input.remoteModelId || model?.remoteModelId || input.modelId || "unknown";
    const providerName =
      provider?.name ??
      (providerId === "mock"
        ? "本地 Mock"
        : providerId === "unknown"
          ? "未关联供应商"
          : providerId);
    const modelName = model?.name ?? remoteModelId;
    return {
      key: `${providerId}::${remoteModelId}`,
      providerId,
      providerName,
      modelId: model?.id ?? input.modelId ?? null,
      remoteModelId,
      modelName,
      simulated: Boolean(input.simulated) || provider?.adapter === "mock",
    };
  };

  const overall = createAccumulator();
  const runtime = createAccumulator();
  const production = createAccumulator();
  const mockConversations = createAccumulator();
  const regressionTotal = createAccumulator();

  const modelBuckets = new Map<
    string,
    {
      meta: ReturnType<typeof resolveModelMeta>;
      acc: Accumulator;
      productionTokens: number;
      hasProduction: boolean;
      testTokens: number;
      hasTest: boolean;
    }
  >();

  const recordModelCall = (
    rawMeta: Parameters<typeof resolveModelMeta>[0],
    call: Parameters<typeof addCall>[1],
    isTestCall: boolean,
    totalForCall: number | null,
  ) => {
    const meta = resolveModelMeta(rawMeta);
    let bucket = modelBuckets.get(meta.key);
    if (!bucket) {
      bucket = {
        meta,
        acc: createAccumulator(),
        productionTokens: 0,
        hasProduction: false,
        testTokens: 0,
        hasTest: false,
      };
      modelBuckets.set(meta.key, bucket);
    }
    addCall(bucket.acc, call);
    if (totalForCall !== null) {
      if (isTestCall) {
        bucket.testTokens += totalForCall;
        bucket.hasTest = true;
      } else {
        bucket.productionTokens += totalForCall;
        bucket.hasProduction = true;
      }
    }
  };

  const agentBuckets = new Map<
    string,
    {
      acc: Accumulator;
      simulatedCalls: number;
      productionTokens: number;
      hasProduction: boolean;
      testTokens: number;
      hasTest: boolean;
    }
  >();

  const ensureAgent = (agentId: string) => {
    let bucket = agentBuckets.get(agentId);
    if (!bucket) {
      bucket = {
        acc: createAccumulator(),
        simulatedCalls: 0,
        productionTokens: 0,
        hasProduction: false,
        testTokens: 0,
        hasTest: false,
      };
      agentBuckets.set(agentId, bucket);
    }
    return bucket;
  };

  const convNames = new Map(store.archive.conversations().map((conv) => [conv.id, conv] as const));

  const convBuckets = new Map<
    string,
    {
      id: string;
      name: string;
      platform: string;
      connectorId: string;
      isTest: boolean;
      allSimulated: boolean;
      acc: Accumulator;
      mainTokens: number;
      hasMain: boolean;
      subagentTokens: number;
      hasSubagent: boolean;
      latestAt: string | null;
    }
  >();

  for (const call of store.executions.llmCalls(sinceIso)) {
    const isTestCall = call.platform === "mock" || call.simulated;
    const totalForCall =
      typeof call.input === "number" && typeof call.output === "number"
        ? call.input + call.output
        : null;

    addCall(overall, call);
    addCall(runtime, call);
    if (isTestCall) {
      addCall(mockConversations, call);
    } else {
      addCall(production, call);
    }

    const agentBucket = ensureAgent(call.agentId);
    addCall(agentBucket.acc, call);
    recordModelCall(
      {
        providerId: call.providerId,
        modelId: call.modelId,
        remoteModelId: call.remoteModelId,
        simulated: call.simulated,
      },
      call,
      isTestCall,
      totalForCall,
    );
    if (call.simulated) agentBucket.simulatedCalls += 1;
    if (totalForCall !== null) {
      if (isTestCall) {
        agentBucket.testTokens += totalForCall;
        agentBucket.hasTest = true;
      } else {
        agentBucket.productionTokens += totalForCall;
        agentBucket.hasProduction = true;
      }
    }

    let conv = convBuckets.get(call.conversationKey);
    if (!conv) {
      const meta = convNames.get(call.conversationKey);
      conv = {
        id: call.conversationKey,
        name: meta?.name ?? call.conversationKey,
        platform: meta?.platform ?? call.platform,
        connectorId: meta?.connectorId ?? call.connectorId,
        isTest: (meta?.platform ?? call.platform) === "mock",
        allSimulated: true,
        acc: createAccumulator(),
        mainTokens: 0,
        hasMain: false,
        subagentTokens: 0,
        hasSubagent: false,
        latestAt: null,
      };
      convBuckets.set(call.conversationKey, conv);
    }
    if (!call.simulated) conv.allSimulated = false;
    addCall(conv.acc, call);
    if (totalForCall !== null) {
      if (call.agentId === mainAgentId) {
        conv.mainTokens += totalForCall;
        conv.hasMain = true;
      } else {
        conv.subagentTokens += totalForCall;
        conv.hasSubagent = true;
      }
    }
    if (call.startedAt && (!conv.latestAt || call.startedAt > conv.latestAt)) {
      conv.latestAt = call.startedAt;
    }
  }

  let reportCount = 0;
  let scenarioCount = 0;
  let passedCount = 0;
  const reports: UsageRegressionReport[] = [];

  if (regressionDir && existsSync(regressionDir)) {
    const files = readdirSync(regressionDir).filter((file) => file.endsWith(".json"));
    for (const fileName of files) {
      const fullPath = join(regressionDir, fileName);
      let parsed: RawRegressionFile;
      try {
        parsed = JSON.parse(readFileSync(fullPath, "utf8")) as RawRegressionFile;
      } catch {
        continue;
      }
      if (!Array.isArray(parsed.results)) continue;
      let createdAt =
        typeof parsed.createdAt === "string" && parsed.createdAt.trim() ? parsed.createdAt : null;
      if (!createdAt) {
        try {
          createdAt = statSync(fullPath).mtime.toISOString();
        } catch {
          createdAt = null;
        }
      }
      if (sinceIso && createdAt && createdAt < sinceIso) continue;

      const reportAcc = createAccumulator();
      let fileScenarios = 0;
      let filePassed = 0;
      const modelsSeen = new Set<string>();
      if (typeof parsed.binding?.remoteModelId === "string" && parsed.binding.remoteModelId) {
        modelsSeen.add(parsed.binding.remoteModelId);
      }

      for (const scenario of parsed.results as RawRegressionScenario[]) {
        if (!scenario || typeof scenario !== "object") continue;
        fileScenarios += 1;
        if (scenario.passed === true) filePassed += 1;
        const modelCalls = scenario.metrics?.modelCalls;
        if (!Array.isArray(modelCalls)) continue;
        for (const rawCall of modelCalls as RawRegressionModelCall[]) {
          if (!rawCall || typeof rawCall !== "object") continue;
          const usage = rawCall.usage ?? {};
          const call = {
            ...(typeof rawCall.state === "string" ? { state: rawCall.state } : {}),
            input: typeof usage.input === "number" ? usage.input : null,
            output: typeof usage.output === "number" ? usage.output : null,
            cachedInput: typeof usage.cachedInput === "number" ? usage.cachedInput : null,
            estimated: Boolean(usage.estimated),
            ttftMs: typeof rawCall.ttftMs === "number" ? rawCall.ttftMs : null,
            durationMs: typeof rawCall.durationMs === "number" ? rawCall.durationMs : null,
          };
          addCall(reportAcc, call);
          addCall(regressionTotal, call);
          addCall(overall, call);

          const totalForCall =
            call.input !== null && call.output !== null
              ? Math.max(0, Math.round(call.input)) + Math.max(0, Math.round(call.output))
              : null;
          recordModelCall(
            {
              providerId:
                typeof rawCall.providerId === "string"
                  ? rawCall.providerId
                  : typeof parsed.binding?.providerId === "string"
                    ? parsed.binding.providerId
                    : null,
              modelId:
                typeof rawCall.modelId === "string"
                  ? rawCall.modelId
                  : typeof parsed.binding?.modelId === "string"
                    ? parsed.binding.modelId
                    : null,
              remoteModelId:
                typeof rawCall.remoteModelId === "string"
                  ? rawCall.remoteModelId
                  : typeof parsed.binding?.remoteModelId === "string"
                    ? parsed.binding.remoteModelId
                    : null,
              simulated: rawCall.simulated === true,
            },
            call,
            true,
            totalForCall,
          );

          if (typeof rawCall.remoteModelId === "string" && rawCall.remoteModelId) {
            modelsSeen.add(rawCall.remoteModelId);
          }

          const agentId =
            typeof rawCall.agentId === "string" && rawCall.agentId.trim()
              ? rawCall.agentId.trim()
              : "unknown";
          const agentBucket = ensureAgent(agentId);
          addCall(agentBucket.acc, call);
          if (rawCall.simulated === true) agentBucket.simulatedCalls += 1;
          if (call.input !== null && call.output !== null) {
            agentBucket.testTokens +=
              Math.max(0, Math.round(call.input)) + Math.max(0, Math.round(call.output));
            agentBucket.hasTest = true;
          }
        }
      }

      reportCount += 1;
      scenarioCount += fileScenarios;
      passedCount += filePassed;
      reports.push({
        fileName,
        createdAt,
        scenarioCount: fileScenarios,
        passedCount: filePassed,
        modelLabel: modelsSeen.size ? [...modelsSeen].slice(0, 2).join(" / ") : null,
        ...finalizeMetrics(reportAcc),
      });
    }
  }

  reports.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));

  const byAgent: UsageAgentItem[] = [...agentBuckets.entries()]
    .map(([agentId, bucket]) => ({
      agentId,
      isSubagent: isSubagentId(agentId),
      isLegacy: !knownAgentIdSet.has(agentId),
      simulatedCalls: bucket.simulatedCalls,
      productionTokens: bucket.hasProduction ? bucket.productionTokens : null,
      testTokens: bucket.hasTest ? bucket.testTokens : null,
      ...finalizeMetrics(bucket.acc),
    }))
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.callCount - a.callCount);

  const byModel: UsageModelItem[] = [...modelBuckets.values()]
    .map((bucket) => ({
      ...bucket.meta,
      productionTokens: bucket.hasProduction ? bucket.productionTokens : null,
      testTokens: bucket.hasTest ? bucket.testTokens : null,
      ...finalizeMetrics(bucket.acc),
    }))
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.callCount - a.callCount);

  const byConversation: UsageConversationItem[] = [...convBuckets.values()]
    .map((conv) => ({
      id: conv.id,
      name: conv.name,
      platform: conv.platform,
      connectorId: conv.connectorId,
      isTest: conv.isTest || (conv.acc.callCount > 0 && conv.allSimulated),
      mainTokens: conv.hasMain ? conv.mainTokens : null,
      subagentTokens: conv.hasSubagent ? conv.subagentTokens : null,
      latestAt: conv.latestAt,
      ...finalizeMetrics(conv.acc),
    }))
    .sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || b.callCount - a.callCount);

  return {
    range,
    generatedAt: nowDate.toISOString(),
    overall: finalizeMetrics(overall),
    runtime: finalizeMetrics(runtime),
    production: finalizeMetrics(production),
    mockConversations: finalizeMetrics(mockConversations),
    regression: {
      reportCount,
      scenarioCount,
      passedCount,
      reports: reports.slice(0, 60),
      ...finalizeMetrics(regressionTotal),
    },
    byAgent,
    byModel,
    byConversation,
  };
}
