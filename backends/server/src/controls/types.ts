import { z } from "zod";
import {
  agentBindingSchema,
  systemEventKindSchema,
  usageRangeSchema,
  type AgentBinding,
  type BuildInfo,
  type ConnectorView,
} from "@agent-platform/api-contracts";
import type { ManualCompactResult } from "@agent-platform/core";
import type { ArchivedMessage, PlatformStore } from "@agent-platform/store";
import type { ToolContext, ToolReply } from "@agent-platform/tools";
import type { AgentMcp } from "../agent-mcp.js";
import type { BuiltinMcpRegistry } from "../builtin-mcp.js";
import type { ConfigurationService } from "../configuration.js";
import type { McpExtensions } from "../mcp.js";
import type { SystemBroadcastService } from "../system-broadcast.js";
import type { ModelPricingCatalog } from "../pricing-catalog.js";
import type { UpdateControl } from "../updates.js";

export const emptyInput = z.strictObject({});

export const manageAdminInput = z.strictObject({
  userId: z.string().trim().min(1).max(128).describe("已识别用户精确 ID"),
  action: z.enum(["grant", "revoke"]),
});

export const compactInput = z.strictObject({
  mode: z.enum(["all", "research_only"]).optional().describe("all(默认) 或 research_only"),
  keepRecent: z.number().int().min(0).max(10).optional().describe("保留最近条数 0–10"),
});

export const adjustContextInput = z.strictObject({
  revision: agentBindingSchema.shape.revision.optional(),
  maxContextTokens: z
    .number()
    .int()
    .min(1024)
    .max(10_000_000)
    .nullable()
    .describe("上限 token，null 恢复默认"),
});

export const noticeSubscriptionInput = z.strictObject({
  action: z.enum(["status", "subscribe", "unsubscribe"]),
});

export const configurableAgentIdSchema = z.enum([
  "chat.main",
  "worker.fast",
  "worker.heavy",
  "system.memory",
  "system.guard",
]);

export const mcpAssignableAgentIdSchema = z.enum(["chat.main", "worker.fast", "worker.heavy"]);

export const agentSettingsInput = z.strictObject({
  agentId: configurableAgentIdSchema.optional(),
});

export const agentConfigureInput = z.strictObject({
  agentId: configurableAgentIdSchema.optional(),
  revision: agentBindingSchema.shape.revision,
  models: agentBindingSchema.shape.models.optional().describe("首项主用，其余回退"),
  temperature: agentBindingSchema.shape.temperature.optional(),
  reasoningEffort: agentBindingSchema.shape.reasoningEffort.optional(),
  guardEnabled: z.boolean().optional().describe("仅 system.guard 可用"),
  wallMs: z
    .number()
    .int()
    .min(100)
    .max(1_800_000)
    .optional()
    .describe("单次执行超时毫秒数（100–1,800,000）"),
  maxOutputTokens: z
    .number()
    .int()
    .min(16)
    .max(131_072)
    .nullable()
    .optional()
    .describe("单次生成输出 token 上限（16–131,072），null 表示交给模型默认上限"),
  maxContextTokens: z.number().int().min(1024).max(10_000_000).nullable().optional(),
});

export const mcpCheckInput = z.strictObject({
  serverId: z.string().trim().min(1).max(80).describe("MCP 服务 ID"),
});

export const agentMcpStatusInput = z.strictObject({
  agentId: mcpAssignableAgentIdSchema.optional().default("worker.fast"),
});

export const agentMcpAssignInput = z.strictObject({
  agentId: mcpAssignableAgentIdSchema,
  toolIds: z.array(z.string().trim().min(1).max(128)).max(80),
});

export const diagnosticsInput = z.strictObject({
  limit: z.number().int().min(1).max(20).optional().default(8),
  currentConversationOnly: z.boolean().optional().default(false),
});

export const directoryInput = z.strictObject({
  scope: z.enum(["all", "groups", "users"]).optional().default("all"),
});

export const usageSummaryInput = z.strictObject({
  range: usageRangeSchema.optional().default("7d"),
  includeConversations: z.boolean().optional().default(true),
});

export const mcpSwitchInput = z.strictObject({
  serverId: z.string().trim().min(1).max(80),
  enabled: z.boolean(),
  toolsets: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  verify: z.boolean().optional().default(false),
});

export const broadcastInput = z.strictObject({
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(1500),
  target: z.enum(["subscribed", "all_groups", "current_group"]).optional().default("subscribed"),
  mode: z.enum(["agent_activate", "direct_send"]).optional().default("agent_activate"),
});

export const broadcastHistoryInput = z.strictObject({
  limit: z.number().int().min(1).max(20).optional().default(10),
  kind: systemEventKindSchema.optional(),
});

export const evaluateUpdateInput = z.strictObject({
  autoApply: z.boolean().optional().default(true),
  allowBroadcast: z.boolean().optional().default(true),
});

export interface Proposal {
  code: string;
  runId: string;
  expires: number;
  requiredRole: "admin" | "owner";
  apply(): string;
}

export interface ContextControl {
  isCompacting(conversationKey: string): boolean;
  compact(
    conversationKey: string,
    currentMessageId: string,
    signal: AbortSignal,
    options?: { keepRecent?: number | undefined; mode?: "all" | "research_only" | undefined },
  ): Promise<ManualCompactResult>;
}

export interface PlatformControlServices {
  mcp?: McpExtensions | undefined;
  builtinMcps?: BuiltinMcpRegistry | undefined;
  agentMcp?: AgentMcp | undefined;
  broadcasts?: SystemBroadcastService | undefined;
  pricing?: ModelPricingCatalog | undefined;
  regressionDir?: string | undefined;
}

export interface AvailableModelOption {
  id: string;
  name: string;
  revision: number;
  simulated: boolean;
}

export interface ControlRuntime {
  readonly store: PlatformStore;
  readonly config: ConfigurationService;
  readonly connectors: () => ConnectorView[];
  readonly build?: BuildInfo | undefined;
  readonly updates?: UpdateControl | undefined;
  readonly contextControl?: ContextControl | undefined;
  readonly services?: PlatformControlServices | undefined;
  binding(agentId?: string): AgentBinding;
  models(): AvailableModelOption[];
  modelLabel(modelId: string | null | undefined): string | null;
  sourceMessage(ctx: ToolContext): ArchivedMessage;
  propose(
    ctx: ToolContext,
    summary: string,
    apply: () => string,
    requiredRole?: Proposal["requiredRole"],
  ): ToolReply | { error: string };
}
