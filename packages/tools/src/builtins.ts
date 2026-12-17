import { z } from "zod";
import type { ArtifactGrepInput, ArtifactReadInput } from "./artifacts/store.js";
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
export interface ToolDiscoverInput {
  group?: string | undefined;
  query?: string | undefined;
  tools?: string[] | undefined;
}
export interface ToolCallInput {
  tool: string;
  args?: Record<string, unknown> | undefined;
}
export interface ToolExecInput {
  code: string;
  timeoutMs?: number | undefined;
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
  discoverTools?(input: ToolDiscoverInput, context: ToolContext): unknown;
  callLazyTool?(input: ToolCallInput, context: ToolContext): Promise<unknown>;
  execToolScript?(input: ToolExecInput, context: ToolContext): Promise<unknown>;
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
        .describe("通常留空。仅明确需要扩大取证范围时填写单任务工具调用预算"),
      maxToolRounds: z.number().int().min(1).max(18).optional().describe("单任务工具轮次预算"),
    })
    .strict();
  const researchSearchSchema = z
    .object({
      query: z.string().trim().min(1).max(200).optional().describe("空格分隔关键词"),
      url: z.string().trim().min(1).max(300).optional().describe("URL 子串"),
      tool: z.string().trim().min(1).max(80).optional().describe("来源工具名"),
      conversationOnly: z.boolean().default(true).describe("仅检索当前会话"),
      limit: z.number().int().min(1).max(20).default(4),
    })
    .strict();
  const researchReadSchema = z
    .object({
      recordId: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .describe("本会话研究记录的 recordId（res_…，不能使用 a1 等 artifactId）"),
      jsonPath: z.string().trim().max(200).optional().describe("可选 JSON 路径"),
      grep: z.string().trim().min(1).max(200).optional().describe("关键词定位（忽略大小写）"),
      startLine: z.number().int().min(1).default(1),
      endLine: z.number().int().min(1).optional().describe("最多 200 行"),
      maxChars: z.number().int().min(500).max(20_000).default(4_000),
    })
    .strict();
  const artifactGrepSchema = z
    .object({
      pattern: z.string().trim().min(1).max(200).describe("关键词或正则"),
      artifactId: z
        .string()
        .trim()
        .regex(/^a\d+$/, "需要 a1 这类本轮 artifactId；res_ 开头请用 research_read")
        .optional()
        .describe("本轮结果的 artifactId 或 rawArtifactId（如 a1）；留空搜全部"),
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
        .regex(/^a\d+$/, "需要 a1 这类本轮 artifactId；res_ 开头请用 research_read")
        .describe("本轮结果的 artifactId 或 rawArtifactId（如 a1），不接受 recordId"),
      jsonPath: z.string().trim().max(200).optional().describe("可选 JSON 路径"),
      startLine: z.number().int().min(1).default(1),
      endLine: z.number().int().min(1).optional().describe("最多 500 行，默认 150 行"),
      maxChars: z.number().int().min(500).max(24_000).default(4_000),
    })
    .strict();
  const toolDiscoverSchema = z
    .object({
      group: z
        .string()
        .trim()
        .min(1)
        .max(64)
        .optional()
        .describe(
          "按分组查看精简参数定义（如 platform / github / web / feeds / sandbox / mcp.<server>）",
        ),
      query: z.string().trim().min(1).max(80).optional().describe("按名称或说明关键词过滤工具"),
      tools: z
        .array(z.string().trim().min(1).max(128))
        .min(1)
        .max(12)
        .optional()
        .describe("指定工具名或别名（如 github.list_repos、platform_status）获取精确参数结构"),
    })
    .strict();
  const toolCallSchema = z
    .object({
      tool: z
        .string()
        .trim()
        .min(1)
        .max(128)
        .describe(
          "工具名或脚本别名（如 github.list_repos、web.search、platform_status、mcp.<server>.<tool>）",
        ),
      args: z.record(z.string(), z.unknown()).optional().describe("传给目标工具的 JSON 参数对象"),
    })
    .strict();
  const toolExecSchema = z
    .object({
      code: z
        .string()
        .trim()
        .min(1)
        .max(12_000)
        .describe(
          "在受限异步沙箱中执行的 JS 代码块：已授权 MCP 工具映射为异步函数（如 github.list_repos(...)、web.search(...)、sandbox.read_file(...)、mcp.<server>.<tool>(...)、call(name, args)），支持 Promise.all 与正则过滤；用 print(...) 或 return 返回精简结果。",
        ),
      timeoutMs: z
        .number()
        .int()
        .min(1_000)
        .max(90_000)
        .optional()
        .describe("脚本超时毫秒数，默认 30000"),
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
      "检索本会话已落盘的本地研究记录。传少量原文关键词或 URL，可同时返回匹配的网页摘录及原链接；足够回答时直接使用，不再调用 research_read 或联网。",
      researchSearchSchema,
      async (input, context, handlers) =>
        handlers.searchResearch ? handlers.searchResearch(input, context) : { records: [] },
    ),
    define(
      "research_read",
      "research_search 的摘录不足时，按 recordId 定点读取本会话研究原文。搜索结果用 sources[i] 定位，抓取正文用 content；只读缺失的字段或行段。",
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
      "在落盘大结果 JSONL（offloaded:true）中按关键词/正则检索，支持 jsonPath。",
      artifactGrepSchema,
      async (input, context, handlers) =>
        handlers.grepArtifact
          ? handlers.grepArtifact(input, context)
          : { error: "Artifact grep handler not configured" },
    ),
    define(
      "artifact_read",
      "按本轮工具结果的 artifactId 分段读取；优先指定 jsonPath 或行号。跨轮研究记录用 research_read。",
      artifactReadSchema,
      async (input, context, handlers) =>
        handlers.readArtifact
          ? handlers.readArtifact(input, context)
          : { error: "Artifact read handler not configured" },
    ),
    define(
      "tool_discover",
      "懒加载查询当前角色可见的 MCP 与平台工具分组、精简参数 Schema 与脚本调用名；不传参列分组概览，传 group/tools/query 查参数。",
      toolDiscoverSchema,
      async (input, context, handlers) =>
        handlers.discoverTools ? handlers.discoverTools(input, context) : { groups: [], tools: [] },
    ),
    define(
      "tool_call",
      "按名称或别名（如 github.list_repos、platform_status）调用单次已授权的懒加载 MCP/平台工具；大结果自动落盘返回 schema 与 artifactId。",
      toolCallSchema,
      async (input, context, handlers) =>
        handlers.callLazyTool
          ? handlers.callLazyTool(input, context)
          : { error: "Lazy tool call handler not configured" },
      120_000,
    ),
    define(
      "tool_exec",
      "在受限异步 JS 沙箱中批量编排已授权 MCP 工具（如 github.list_repos、web.search、sandbox.read_file、mcp.<server>.<tool>）：支持 Promise.all 并发、内存正则过滤与聚合，仅输出紧凑摘要。",
      toolExecSchema,
      async (input, context, handlers) =>
        handlers.execToolScript
          ? handlers.execToolScript(input, context)
          : { error: "Tool script runner not configured" },
      120_000,
    ),
    ...(templates.length
      ? [
          define(
            "agent_delegate",
            "派发独立子任务（1–4 项并发，勿重叠）。research 查公开信息，包括仓库近期更新、提交和发布；coding 用于本地源码级核实、深度 diff 或改代码/测试/PR。已有仓库或提交时直接传给子 Agent，并写清还缺哪条证据。",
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
