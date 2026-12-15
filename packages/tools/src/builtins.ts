import { z } from "zod";
import type { ArtifactGrepInput, ArtifactReadInput } from "./artifacts.js";
import type { ToolContext, ToolDefinition } from "./registry.js";

export interface MemorySaveInput {
  scope: "member" | "group";
  kind: "profile" | "preference" | "summary" | "background" | "consensus" | "decision";
  slot: string;
  content: string;
}
export interface MemoryRecallInput {
  query?: string | undefined;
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
export interface BuiltinToolHandlers {
  read(input: ConversationReadInput): unknown;
  delegate(template: string, tasks: string[], context: ToolContext): Promise<unknown>;
  saveMemory?(input: MemorySaveInput, context: ToolContext): unknown;
  recallMemory?(input: MemoryRecallInput, context: ToolContext): unknown;
  grepArtifact?(input: ArtifactGrepInput, context: ToolContext): unknown;
  readArtifact?(input: ArtifactReadInput, context: ToolContext): unknown;
}

export interface ToolCatalogEntry extends Pick<ToolDefinition, "contract" | "inputSchema"> {
  assigned?: true;
  bind(handlers: BuiltinToolHandlers): ToolDefinition;
}

export function builtinToolCatalog(templates: readonly string[]): ToolCatalogEntry[] {
  const readSchema = z
    .object({
      limit: z.number().int().min(1).max(50).default(20),
      order: z
        .enum(["latest", "earliest"])
        .optional()
        .describe("读取方向：latest（默认，最近消息）或 earliest（最早消息）"),
      query: z
        .string()
        .trim()
        .min(1)
        .max(120)
        .optional()
        .describe("可选：按关键词检索本会话全量历史消息"),
      sender: z.string().trim().min(1).max(80).optional().describe("可选：按发言人昵称或 ID 过滤"),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按 Asia/Shanghai 本地日期精确筛选某一天（YYYY-MM-DD）"),
      startDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按日期区间筛选起始日（YYYY-MM-DD，含当天）"),
      endDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按日期区间筛选结束日（YYYY-MM-DD，含当天）"),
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
      scope: z.enum(["member", "group"]).describe("member=当前发言人长记忆；group=本群记忆"),
      kind: z
        .enum(["profile", "preference", "summary", "background", "consensus", "decision"])
        .describe(
          "member 用 profile/preference（称呼、所在地、领域、技术栈、关注项目、偏好）；group 用 summary（近期话题概览）或 background/consensus/decision（历史议题与决定）",
        ),
      slot: z
        .string()
        .trim()
        .min(1)
        .max(48)
        .describe("精简槽位名，如 称呼、技术栈、话题：缓存方案"),
      content: z.string().trim().min(1).max(500).describe("事实或话题概览简述，不保存密钥或凭据"),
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
      query: z.string().trim().min(1).max(200).optional().describe("检索关键词，留空返回最近记忆"),
      includeArchive: z.boolean().default(true).describe("是否同时回查本会话归档原文（重记忆）"),
      limit: z.number().int().min(1).max(20).default(10),
    })
    .strict();
  const delegateSchema = z
    .object({
      template: z.enum(templates),
      tasks: z.array(z.string().min(1).max(4000)).min(1).max(4),
    })
    .strict();
  const artifactGrepSchema = z
    .object({
      pattern: z.string().trim().min(1).max(200).describe("要搜索的关键词或正则表达式"),
      artifactId: z
        .string()
        .trim()
        .regex(/^a\d+$/)
        .optional()
        .describe("落盘结果 ID（如 a1）；留空则搜索本次运行中所有已落盘的工具 JSON 结果"),
      jsonPath: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe("可选 JSON 路径（如 content、files[].patch、items[0:10]），只在该节点内搜索"),
      regex: z.boolean().default(false).describe("是否按正则表达式匹配，默认纯文本子串"),
      ignoreCase: z.boolean().default(true).describe("是否忽略大小写，默认 true"),
      contextLines: z
        .number()
        .int()
        .min(0)
        .max(5)
        .default(2)
        .describe("命中行前后附带的上下文行数，默认 2"),
      maxMatches: z.number().int().min(1).max(50).default(20).describe("最多返回命中条数，默认 20"),
    })
    .strict();
  const artifactReadSchema = z
    .object({
      artifactId: z
        .string()
        .trim()
        .regex(/^a\d+$/)
        .describe("落盘结果 ID（如 a1）"),
      jsonPath: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe("可选 JSON 路径（如 content、files[0].patch、items[0:5]、files[].filename）"),
      startLine: z.number().int().min(1).default(1).describe("起始行号（从 1 开始），默认 1"),
      endLine: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("结束行号（默认 startLine+79，单次最多 150 行）"),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(12_000)
        .default(6_000)
        .describe("单次最大返回字符数，默认 6000"),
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
      "读取或检索当前会话永久落盘的原始消息（支持 latest 最近 / earliest 最早、按某一天 date 或日期区间 startDate~endDate、发言人 sender、正文关键词 query 自由组合筛选）。不能查询其他会话。",
      readSchema,
      async (input, _context, handlers) => handlers.read(input),
    ),
    define(
      "memory_save",
      "主动保存或更新本会话的长期/短期记忆（支持用户明确要求记住，或模型主动发现值得长期保留的称呼、领域、技术栈、关注项目、偏好、话题概览与群决定）。仅限当前发言人或当前会话，不保存密码/密钥。",
      memorySaveSchema,
      async (input, context, handlers) =>
        handlers.saveMemory
          ? handlers.saveMemory(input, context)
          : { saved: false, reason: "Memory save handler not configured" },
    ),
    define(
      "memory_recall",
      "回查本会话的记忆（用户长记忆、群短记忆话题概览、群长记忆历史议题）及归档聊天原文（重记忆）。当用户询问之前聊过的内容或需要核对过往讨论时调用。",
      memoryRecallSchema,
      async (input, context, handlers) =>
        handlers.recallMemory
          ? handlers.recallMemory(input, context)
          : { memories: [], archive: [] },
    ),
    define(
      "math_calculate",
      "用代码执行加、减、乘、除，返回实测计算值。禁止执行任意代码。",
      mathSchema,
      async (input) => {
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
      },
    ),
    define(
      "artifact_grep",
      "在已落盘的大体积工具 JSON 结果中按关键词/正则精确检索（当工具返回 offloaded:true 与 artifactId 时使用）。支持按 jsonPath 聚焦字段并带上下文行返回，避免把整份大文件灌入上下文。",
      artifactGrepSchema,
      async (input, context, handlers) =>
        handlers.grepArtifact
          ? handlers.grepArtifact(input, context)
          : { error: "Artifact grep handler not configured" },
    ),
    define(
      "artifact_read",
      "按 artifactId、可选 jsonPath 和行号区间精确读取已落盘的工具 JSON 结果片段（如读取某个字段、数组切片或指定行范围），单次返回受限以保护上下文。",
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
            "单次调用即可并行派发 1 至 4 个独立任务到同一模板（请把同一批并行子任务放进同一次调用的 tasks 数组，不要拆成多次 agent_delegate 调用）。多维资讯查证或 GitHub 候选比较：浅查找到入口后用 dig，按待核实问题或候选仓库各写一项 tasks，附来源 URL 或 owner/repo，让 Dig 查原文、README、发布记录等并反馈证据。其他模板：summarizer 离线摘要；web_research 联网取证；math 复杂推导；coding 复杂编程分析。只提供完成派单所需信息，子 Agent 不再派发。",
            delegateSchema,
            (input, context, handlers) => handlers.delegate(input.template, input.tasks, context),
            180_000,
          ),
        ]
      : []),
  ];
}
