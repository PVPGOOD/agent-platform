import { z } from "zod";
import type { ArtifactGrepInput, ArtifactReadInput } from "./artifacts.js";
import type { ToolContext, ToolDefinition } from "./registry.js";

export interface MemorySaveInput {
  scope: "member" | "group";
  kind: "profile" | "preference" | "summary" | "background" | "consensus" | "decision";
  slot: string;
  content: string;
  horizon?: "short" | "medium" | "long" | undefined;
  activation?: "global" | "contextual" | undefined;
  tags?: string[] | undefined;
}
export interface MemoryRecallInput {
  slots?: string[] | undefined;
  query?: string | undefined;
  speaker?: string | undefined;
  kind?: "profile" | "preference" | "summary" | "background" | "consensus" | "decision" | undefined;
  date?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
  includeArchive?: boolean | undefined;
  limit?: number | undefined;
}
export interface ConversationReadInput {
  limit: number;
  order?: "latest" | "earliest" | undefined;
  query?: string | undefined;
  sender?: string | undefined;
  date?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
}
export interface ResearchSearchToolInput {
  query?: string | undefined;
  url?: string | undefined;
  tool?: string | undefined;
  conversationOnly?: boolean | undefined;
  limit?: number | undefined;
}
export interface ResearchReadToolInput {
  recordId: string;
  jsonPath?: string | undefined;
  grep?: string | undefined;
  startLine?: number | undefined;
  endLine?: number | undefined;
  maxChars?: number | undefined;
}
export interface SkillsReadInput {
  names: string[];
}
export interface DelegateBudget {
  maxToolCalls?: number | undefined;
  maxToolRounds?: number | undefined;
}
export interface BuiltinToolHandlers {
  read(input: ConversationReadInput): unknown;
  delegate(
    template: string,
    tasks: string[],
    context: ToolContext,
    budget?: DelegateBudget,
  ): Promise<unknown>;
  saveMemory?(input: MemorySaveInput, context: ToolContext): unknown;
  recallMemory?(input: MemoryRecallInput, context: ToolContext): unknown;
  searchResearch?(input: ResearchSearchToolInput, context: ToolContext): unknown;
  readResearch?(input: ResearchReadToolInput, context: ToolContext): unknown;
  readSkills?(input: SkillsReadInput, context: ToolContext): unknown;
  grepArtifact?(input: ArtifactGrepInput, context: ToolContext): unknown;
  readArtifact?(input: ArtifactReadInput, context: ToolContext): unknown;
}

export interface ToolCatalogEntry extends Pick<ToolDefinition, "contract" | "inputSchema"> {
  assigned?: true;
  defaultWorkspaceCommand?: true;
  bind(handlers: BuiltinToolHandlers): ToolDefinition;
}

export function builtinToolCatalog(templates: readonly string[]): ToolCatalogEntry[] {
  const readSchema = z
    .object({
      limit: z.number().int().min(1).max(50).default(20),
      order: z.enum(["latest", "earliest"]).optional().describe("latest(默认) 或 earliest"),
      query: z.string().trim().min(1).max(120).optional().describe("正文关键词"),
      sender: z.string().trim().min(1).max(80).optional().describe("发言人昵称或 ID"),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("本地日期 YYYY-MM-DD"),
      startDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("起始日 YYYY-MM-DD"),
      endDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("结束日 YYYY-MM-DD"),
    })
    .strict();
  const skillsReadSchema = z
    .object({
      names: z
        .array(z.string().trim().min(1).max(128))
        .min(1)
        .max(6)
        .describe("Skill 或 <skill>/<ref.md> 名称列表（1–6 项）"),
    })
    .strict();
  const mathSchema = z
    .object({
      operation: z.enum(["add", "subtract", "multiply", "divide"]),
      a: z.number(),
      b: z.number(),
    })
    .strict();
  const memorySaveSchema = z
    .object({
      scope: z.enum(["member", "group"]).describe("member=发言人；group=本群"),
      kind: z
        .enum(["profile", "preference", "summary", "background", "consensus", "decision"])
        .describe("member: profile/preference；group: summary/background/consensus/decision"),
      slot: z.string().trim().min(1).max(48).describe("简短槽位名"),
      content: z.string().trim().min(1).max(500).describe("事实或偏好，禁存凭据"),
      horizon: z.enum(["short", "medium", "long"]).optional().describe("short / medium / long"),
      activation: z
        .enum(["global", "contextual"])
        .optional()
        .describe("global 常驻（偏好/雷点）；contextual 按需"),
      tags: z.array(z.string().trim().min(1).max(24)).max(6).optional().describe("2–5 个检索标签"),
    })
    .strict()
    .refine(
      ({ scope, kind }) =>
        scope === "member"
          ? kind === "profile" || kind === "preference"
          : kind !== "profile" && kind !== "preference",
      "member 仅允许 profile/preference，group 仅允许 summary/background/consensus/decision",
    );
  const memoryRecallSchema = z
    .object({
      slots: z
        .array(z.string().trim().min(1).max(48))
        .min(1)
        .max(8)
        .optional()
        .describe("按需读取 memoryIndex 中的槽位或标签"),
      query: z.string().trim().min(1).max(200).optional().describe("空格分隔关键词，留空返回近期"),
      speaker: z.string().trim().min(1).max(80).optional().describe("发言人昵称或 ID"),
      kind: z
        .enum(["profile", "preference", "summary", "background", "consensus", "decision"])
        .optional(),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("YYYY-MM-DD"),
      startDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("YYYY-MM-DD"),
      endDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("YYYY-MM-DD"),
      includeArchive: z.boolean().default(true).describe("是否联动回查归档原文"),
      limit: z.number().int().min(1).max(20).default(10),
    })
    .strict();
  const delegateSchema = z
    .object({
      template: z.enum(templates),
      tasks: z
        .array(z.string().min(1).max(4000))
        .min(1)
        .max(4)
        .describe("1–4 项互斥子任务并行执行，禁重复搜同一主题"),
      maxToolCalls: z
        .number()
        .int()
        .min(2)
        .max(40)
        .optional()
        .describe("单任务工具调用预算（简单查证 4–8，复杂多仓 12–30）"),
      maxToolRounds: z.number().int().min(1).max(18).optional().describe("单任务工具轮次预算"),
    })
    .strict();
  const researchSearchSchema = z
    .object({
      query: z.string().trim().min(1).max(200).optional().describe("空格分隔关键词"),
      url: z.string().trim().min(1).max(300).optional().describe("URL 子串"),
      tool: z.string().trim().min(1).max(80).optional().describe("来源工具名"),
      conversationOnly: z.boolean().default(true).describe("仅检索当前会话"),
      limit: z.number().int().min(1).max(20).default(8),
    })
    .strict();
  const researchReadSchema = z
    .object({
      recordId: z.string().trim().min(1).max(80).describe("本会话研究记录 ID"),
      jsonPath: z.string().trim().max(200).optional().describe("可选 JSON 路径"),
      grep: z.string().trim().min(1).max(200).optional().describe("关键词定位（忽略大小写）"),
      startLine: z.number().int().min(1).default(1),
      endLine: z.number().int().min(1).optional().describe("最多 200 行"),
      maxChars: z.number().int().min(500).max(20_000).default(10_000),
    })
    .strict();
  const artifactGrepSchema = z
    .object({
      pattern: z.string().trim().min(1).max(200).describe("关键词或正则"),
      artifactId: z
        .string()
        .trim()
        .regex(/^a\d+$/)
        .optional()
        .describe("如 a1，留空搜全部"),
      jsonPath: z.string().trim().max(200).optional().describe("可选 JSON 路径"),
      regex: z.boolean().default(false),
      ignoreCase: z.boolean().default(true),
      contextLines: z.number().int().min(0).max(5).default(2),
      maxMatches: z.number().int().min(1).max(50).default(20),
    })
    .strict();
  const artifactReadSchema = z
    .object({
      artifactId: z
        .string()
        .trim()
        .regex(/^a\d+$/)
        .describe("如 a1"),
      jsonPath: z.string().trim().max(200).optional().describe("可选 JSON 路径"),
      startLine: z.number().int().min(1).default(1),
      endLine: z.number().int().min(1).optional().describe("最多 500 行"),
      maxChars: z.number().int().min(500).max(32_000).default(16_000),
    })
    .strict();
  function define<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    handler: (
      input: z.infer<S>,
      context: ToolContext,
      handlers: BuiltinToolHandlers,
    ) => Promise<unknown>,
    timeoutMs = 30_000,
  ): ToolCatalogEntry {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(schema);
    const contract: ToolDefinition["contract"] = {
      name,
      description,
      requiredRole: "member",
      risk: "read",
      sideEffects: false,
      idempotent: true,
      scope: "conversation",
      timeoutMs,
      category: "builtin",
    };
    return {
      contract,
      inputSchema,
      bind: (handlers) => ({
        contract,
        inputSchema,
        parseInput: (input) => schema.parse(input),
        handler: (input, context) => handler(input as z.infer<S>, context, handlers),
      }),
    };
  }
  return [
    define(
      "conversation_read",
      "检索当前会话归档消息（按方向、日期、发言人、关键词筛选），仅限本会话。",
      readSchema,
      async (input, _context, handlers) => handlers.read(input),
    ),
    define(
      "memory_save",
      "静默保存或更新当前发言人/本群记忆（用户明确要求记住或沟通偏好/雷点/稳定喜好），禁存凭据。",
      memorySaveSchema,
      async (input, context, handlers) =>
        handlers.saveMemory
          ? handlers.saveMemory(input, context)
          : { saved: false, reason: "Memory save handler not configured" },
    ),
    define(
      "memory_recall",
      "按槽位、关键词、发言人、类型或日期读取记忆并联动回查归档原文；上下文有 memoryIndex 或追问历史时调用。",
      memoryRecallSchema,
      async (input, context, handlers) =>
        handlers.recallMemory
          ? handlers.recallMemory(input, context)
          : { memories: [], archive: [] },
    ),
    define(
      "research_search",
      "检索本会话已落盘的本地研究记录（联网/网页/GitHub），追问细节优先先查本地再决定是否重搜。",
      researchSearchSchema,
      async (input, context, handlers) =>
        handlers.searchResearch ? handlers.searchResearch(input, context) : { records: [] },
    ),
    define(
      "research_read",
      "按 recordId 读取本会话落盘研究原文（支持 grep、jsonPath 与行范围）。",
      researchReadSchema,
      async (input, context, handlers) =>
        handlers.readResearch
          ? handlers.readResearch(input, context)
          : { error: "Research read handler not configured" },
    ),
    define(
      "skills_read",
      "按需读取专项 Skill（`<name>` 或 `<name>/<ref.md>`），已在上下文中勿重复读取。",
      skillsReadSchema,
      async (input, context, handlers) =>
        handlers.readSkills
          ? handlers.readSkills(input, context)
          : { error: "Skills read handler not configured" },
    ),
    define("math_calculate", "精确四则运算，返回实测值。", mathSchema, async (input) => {
      if (input.operation === "divide" && input.b === 0) throw new Error("Division by zero");
      const result =
        input.operation === "add"
          ? input.a + input.b
          : input.operation === "subtract"
            ? input.a - input.b
            : input.operation === "multiply"
              ? input.a * input.b
              : input.a / input.b;
      if (!Number.isFinite(result)) throw new Error("Non-finite result");
      return { ...input, result, verified: true };
    }),
    define(
      "artifact_grep",
      "在落盘大结果 JSON（offloaded:true）中按关键词/正则检索，支持 jsonPath。",
      artifactGrepSchema,
      async (input, context, handlers) =>
        handlers.grepArtifact
          ? handlers.grepArtifact(input, context)
          : { error: "Artifact grep handler not configured" },
    ),
    define(
      "artifact_read",
      "按 artifactId、jsonPath 与行号区间分段读取落盘大结果 JSON。",
      artifactReadSchema,
      async (input, context, handlers) =>
        handlers.readArtifact
          ? handlers.readArtifact(input, context)
          : { error: "Artifact read handler not configured" },
    ),
    ...(templates.length
      ? [
          define(
            "agent_delegate",
            "派发独立子任务给专职子 Agent（1–4 项并发，勿重叠）。research=联网搜索/网页抓取/资讯/GitHub 公开 API；coding=拉取仓库/源码精读/git diff/改代码/测试/PR。写清目标与已知链接/仓库，不传无关私密信息。",
            delegateSchema,
            (input, context, handlers) =>
              handlers.delegate(input.template, input.tasks, context, {
                ...(input.maxToolCalls !== undefined ? { maxToolCalls: input.maxToolCalls } : {}),
                ...(input.maxToolRounds !== undefined
                  ? { maxToolRounds: input.maxToolRounds }
                  : {}),
              }),
            300_000,
          ),
        ]
      : []),
  ];
}
