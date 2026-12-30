import { z } from "zod";

export const regressionSuiteSchema = z.enum([
  "basic",
  "domains",
  "github",
  "persona",
  "skills",
  "group",
  "tools",
  "research",
  "leakage",
  "memory",
  "agentic-bench",
]);

export const regressionCacheAlertSchema = z.object({
  code: z.string(),
  severity: z.enum(["info", "warn", "error"]).or(z.string()),
  title: z.string(),
  detail: z.string(),
  suggestion: z.string().optional(),
  scenarioId: z.string().optional(),
});

export const regressionAgentBreakdownSchema = z.object({
  agentId: z.string(),
  modelCalls: z.number(),
  toolCalls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  durationMs: z.number(),
  budget: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const regressionDecisionDispatchSchema = z.object({
  tier: z.string().optional(),
  mode: z.string().optional(),
  budget: z.record(z.string(), z.unknown()).optional(),
});

export const regressionModelDecisionSchema = z.object({
  nodeId: z.string(),
  agentId: z.string(),
  modelId: z.string().nullable(),
  purpose: z.string().nullable(),
  state: z.string(),
  action: z.enum(["reply", "tool_calls", "dispatch", "failed"]),
  requestedTools: z.array(z.string()),
  dispatches: z.array(regressionDecisionDispatchSchema).optional(),
  durationMs: z.number().nullable(),
  ttftMs: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cachedInputTokens: z.number().nullable(),
  error: z.string().nullable(),
});

export const regressionToolCallSchema = z.object({
  agentId: z.string().optional(),
  name: z.string(),
  kind: z.string().optional(),
  state: z.string(),
  error: z.string().nullable().optional(),
  durationMs: z.number().nullable().optional(),
  guard: z.string().nullable().optional(),
});

export const regressionTurnSummarySchema = z.object({
  runId: z.string().nullable().optional(),
  expected: z.string(),
  answer: z.string().nullable(),
  scene: z.string().nullable(),
  deliveryMs: z.number().nullable(),
  firstVisibleWaitMs: z.number().nullable().optional(),
  finalAnswerWaitMs: z.number().nullable().optional(),
  maxSilenceGapMs: z.number().nullable().optional(),
  visibleReplyCount: z.number().optional(),
  deliveryStates: z.array(z.string()),
  toolCount: z.number(),
  modelCallCount: z.number(),
});

export const regressionUserWaitSummarySchema = z.object({
  turnCount: z.number(),
  avgFirstVisibleWaitMs: z.number().nullable(),
  maxFirstVisibleWaitMs: z.number().nullable(),
  avgFinalAnswerWaitMs: z.number().nullable(),
  p95FinalAnswerWaitMs: z.number().nullable(),
  maxFinalAnswerWaitMs: z.number().nullable(),
  maxSilenceGapMs: z.number().nullable(),
  totalFinalAnswerWaitMs: z.number(),
});

export const regressionScenarioResultSchema = z.object({
  id: z.string(),
  suite: z.string(),
  agentId: z.string(),
  passed: z.boolean(),
  failures: z.array(z.string()),
  runState: z.string().nullable(),
  runError: z.string().nullable(),
  answer: z.string().nullable(),
  finalModelId: z.string().nullable(),
  guardEnabled: z.boolean(),
  visibleTools: z.array(z.string()),
  tools: z.array(regressionToolCallSchema),
  agentBreakdown: z.array(regressionAgentBreakdownSchema),
  decisions: z.array(regressionModelDecisionSchema),
  metrics: z.object({
    deliveryMs: z.number().nullable(),
    agentMs: z.number().nullable(),
    firstModelTokenMs: z.number().nullable(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    outputTokensPerSec: z.number().nullable(),
    cachedInputTokens: z.number().nullable(),
    cacheHitRate: z.number().nullable(),
    userWait: regressionUserWaitSummarySchema.optional(),
  }),
  cacheAlerts: z.array(regressionCacheAlertSchema),
  failedSteps: z.array(
    z.object({
      name: z.string(),
      kind: z.string().optional(),
      error: z.string().nullable().optional(),
      durationMs: z.number().nullable().optional(),
    }),
  ),
  slowSteps: z.array(
    z.object({
      name: z.string(),
      kind: z.string().optional(),
      durationMs: z.number().nullable().optional(),
    }),
  ),
  turns: z.array(regressionTurnSummarySchema),
});

export const regressionLiveScenarioSchema = z.object({
  id: z.string(),
  suite: z.string(),
  prompt: z.string(),
  startedAt: z.string(),
  completedTurns: z.number(),
  totalTurns: z.number(),
  lastPhase: z.string().nullable().optional(),
  toolCallsSoFar: z.number().optional(),
  modelCallsSoFar: z.number().optional(),
});

export const regressionReportSummarySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string().nullable().optional(),
  status: z.enum(["running", "done", "interrupted"]),
  pid: z.number().nullable().optional(),
  hasExecutionDb: z.boolean().optional(),
  version: z.number(),
  transport: z.string(),
  modelIds: z.array(z.string()),
  totalPlanned: z.number(),
  total: z.number(),
  runningCount: z.number(),
  passed: z.number(),
  failed: z.number(),
  blocked: z.number(),
  executionErrors: z.number(),
  totalInputTokens: z.number(),
  totalOutputTokens: z.number(),
  avgCacheHitRate: z.number().nullable(),
  avgDeliveryMs: z.number().nullable(),
  avgFirstVisibleWaitMs: z.number().nullable().optional(),
  avgFinalAnswerWaitMs: z.number().nullable().optional(),
  maxFinalAnswerWaitMs: z.number().nullable().optional(),
  cacheAlertCount: z.number(),
});

export const regressionReportDetailSchema = regressionReportSummarySchema.extend({
  runningScenarios: z.array(regressionLiveScenarioSchema),
  pendingScenarios: z.array(z.object({ id: z.string(), suite: z.string() })),
  agentBindings: z.array(
    z.object({
      id: z.string(),
      revision: z.number(),
      models: z.array(z.string()),
    }),
  ),
  mcpAssignments: z.array(
    z.object({
      agentId: z.string(),
      revision: z.number(),
      availableToolIds: z.array(z.string()),
    }),
  ),
  results: z.array(regressionScenarioResultSchema),
  blockedItems: z.array(
    z.object({
      id: z.string(),
      agentId: z.string(),
      reason: z.string(),
    }),
  ),
  executionErrorItems: z.array(
    z.object({
      id: z.string(),
      reason: z.string(),
    }),
  ),
  cacheAlerts: z.array(regressionCacheAlertSchema),
});

export const regressionCatalogScenarioSchema = z.object({
  id: z.string(),
  suite: z.string(),
  agentId: z.string(),
  prompt: z.string(),
  turnsCount: z.number(),
  basic: z.boolean(),
  checkPersona: z.boolean(),
});

export const regressionCatalogSchema = z.object({
  available: z.boolean(),
  suites: z.array(z.string()),
  scenarios: z.array(regressionCatalogScenarioSchema),
});

export const regressionRunRequestSchema = z
  .object({
    suites: z
      .array(z.union([regressionSuiteSchema, z.literal("all")]))
      .max(12)
      .optional(),
    scenarios: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
      )
      .max(20)
      .optional(),
    transport: z.enum(["qq", "mock"]).optional().default("qq"),
    concurrency: z.number().int().min(1).max(8).optional().default(1),
  })
  .strict();

export const regressionRunStatusSchema = z.object({
  available: z.boolean(),
  running: z.boolean(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  targetSummary: z.string().nullable(),
  lastExitCode: z.number().nullable(),
  lastReportId: z.string().nullable(),
  logs: z.array(z.string()),
});

export type RegressionReportSummary = z.infer<typeof regressionReportSummarySchema>;
export type RegressionReportDetail = z.infer<typeof regressionReportDetailSchema>;
export type RegressionScenarioResult = z.infer<typeof regressionScenarioResultSchema>;
export type RegressionCatalog = z.infer<typeof regressionCatalogSchema>;
export type RegressionRunRequest = z.infer<typeof regressionRunRequestSchema>;
export type RegressionRunStatus = z.infer<typeof regressionRunStatusSchema>;
