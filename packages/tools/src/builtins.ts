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
  full?: boolean | undefined;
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
const workPlan = z
  .enum([
    "archive",
    "inventory",
    "assessment",
    "repair",
    "direct",
    "single-search",
    "news",
    "official",
    "papers",
    "community",
  ])
  .optional()
  .describe(
    "可选任务模式（切勿填入 depth 的值如 standard/quick/deep；常规调研请省略）：coding 选 archive 解压读包、inventory 纯目录清单、assessment 仓库评价、repair 修复；research 选 single-search 单次检索、direct 指定网页、news 资讯、official 官方、papers 论文、community 社区",
  );
export interface DelegateBudget {
  plan?: z.infer<typeof workPlan>;
  depth?: "quick" | "standard" | "deep" | undefined;
  progress?: string | undefined;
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
  resume?(
    sessionId: string,
    task: string,
    context: ToolContext,
    budget: DelegateBudget,
  ): Promise<unknown>;
  status?(): unknown;
  compact?(sessionId: string): unknown;
  stop?(id: string, mode: "pause" | "finalize"): unknown;
  send?(text: string, choices?: string[]): Promise<{ sent: boolean }>;
  destroy?(sessionId: string): Promise<unknown>;
  saveMemory?(input: MemorySaveInput, context: ToolContext): unknown;
  recallMemory?(input: MemoryRecallInput, context: ToolContext): unknown;
  checkpointResearch?(finding: string, handoff: boolean): unknown;
  searchResearch?(input: ResearchSearchToolInput, context: ToolContext): unknown;
  searchKnowledge?(
    input: {
      query?: string | undefined;
      tag?: string | undefined;
      since?: string | undefined;
      kind?: "official" | "article" | "answer" | undefined;
      limit?: number | undefined;
    },
    context: ToolContext,
  ): unknown;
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
      full: z.boolean().optional().describe("仅在已读指南要点不足时取完整正文"),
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
      template: z
        .enum(templates)
        .describe("项目评价、最早提交与工作区操作选 coding。公开网页与近期资讯选 research。"),
      plan: workPlan,
      depth: z
        .enum(["quick", "standard", "deep"])
        .optional()
        .describe("调研投入，单页或速览 quick，普通核验 standard，复杂多源深研 deep"),
      progress: z
        .string()
        .trim()
        .max(280)
        .default("")
        .describe(
          "随派单立刻发给用户的一句话。优先答能确定的部分，初步印象明确待核实，说明具体核查点。已反馈或无需打断时填空串。",
        ),
      tasks: z
        .array(z.string().trim().min(1).max(4000))
        .min(1)
        .max(4)
        .describe("1–4 项互斥子任务并行执行，禁重复搜同一主题"),
      maxToolCalls: z
        .number()
        .int()
        .min(2)
        .max(40)
        .optional()
        .describe("通常留空。按任务需要调整单任务预算，单次搜索快查填 2"),
      maxToolRounds: z.number().int().min(1).max(18).optional().describe("单任务工具轮次预算"),
    })
    .strict();
  const sessionSchema = z.strictObject({
    sessionId: z.uuid().describe("subagents 或本轮交接返回的 sessionId"),
  });
  const resumeSchema = sessionSchema.extend({
    plan: workPlan,
    depth: delegateSchema.shape.depth,
    task: z.string().trim().min(1).max(4000).describe("只写这次新增的证据缺口或工作"),
    progress: delegateSchema.shape.progress,
    maxToolCalls: delegateSchema.shape.maxToolCalls,
    maxToolRounds: delegateSchema.shape.maxToolRounds,
  });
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
      jsonPath: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe("从落盘字段开始，如 content，不含 result 外层"),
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
      jsonPath: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe("从落盘字段开始，如 content，不含 result 外层"),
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
      args: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "按目标工具签名传 JSON 对象；只传声明的字段，省略不需要的可选参数。签名有 +N 或约束不明时用 tool_discover 查目标。",
        ),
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
      risk: name === "agent_destroy" ? "write" : "read",
      sideEffects: name === "agent_destroy",
      idempotent: !name.startsWith("agent_") && name !== "send_message" && name !== "ask_question",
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
      "knowledge_search",
      "检索本地知识库，传少量实体关键词 query，可加标签 tag 或起始日期 since。kind=official 用于找供应商官方文档、模型、价格、变更日志和实时状态入口；搜索产品/模型系列，可配 tag（如 模型、价格、状态）。入口须读原文才能取证。",
      z
        .strictObject({
          query: z.string().trim().min(1).max(160).optional(),
          tag: z.string().trim().min(1).max(60).optional(),
          since: z.iso.date().optional(),
          kind: z.enum(["official", "article", "answer"]).optional(),
          limit: z.number().int().min(1).max(8).optional(),
        })
        .refine(({ query, tag }) => Boolean(query || tag), "至少提供关键词或标签"),
      async (input, context, handlers) =>
        handlers.searchKnowledge?.(input, context) ?? { items: [] },
    ),
    define(
      "research_checkpoint",
      "深度任务完成独立阶段时记录新增事实和来源，最多四条。handoff=true 结束本子任务，直接交给主代理判断是否继续。",
      z.strictObject({
        finding: z.string().trim().min(1).max(400),
        handoff: z.boolean().default(false),
      }),
      async ({ finding, handoff }, _context, handlers) =>
        handlers.checkpointResearch?.(finding, handoff) ?? { saved: false },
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
      "在受限异步 JS 沙箱中批量编排已授权的懒加载工具，仅可调用目录中的命名空间方法（如 github.list_repos、web.search）；没有全局 fetch 或直接挂载的工具。支持 Promise.all、内存过滤和聚合；单次调用用 tool_call。",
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
            "仅新建独立任务，返回 sessionId。已有证据足够时直接回答。同一任务补查用 agent_resume。需要取证或执行时派一个子任务；明确要求深研且取证范围、交付物互不重叠才并发。research 查公开信息。项目评价和首提交由 coding 单独查本地历史，plan=assessment。coding 负责工作区和沙箱操作（含目录、文件、下载、命令）、源码核实、深度 diff 或改代码/测试/PR。传入已知一手入口、仓库或提交，并写清需要的证据。",
            delegateSchema,
            ({ template, tasks, progress, ...budget }, context, handlers) =>
              handlers.delegate(
                template,
                tasks,
                context,
                progress ? { ...budget, progress } : budget,
              ),
            300_000,
          ),
          define(
            "agent_resume",
            "沿用已有 research 或 coding 任务，只补缺口。按新目标重选计划，解压用 archive，inventory 仅可列目录。已有资料足够时直接回答。与新建合计每轮最多两次。",
            resumeSchema,
            async ({ sessionId, task, progress, ...budget }, context, handlers) =>
              handlers.resume?.(
                sessionId,
                task,
                context,
                progress ? { ...budget, progress } : budget,
              ) ?? { status: "unavailable" },
            300_000,
          ),
          define(
            "agent_status",
            "查看运行中任务的阶段发现、耗时、最近输入与窗口、累计用量、缓存命中率和可精简字符数。事件自动通知，禁止轮询。",
            z.strictObject({}),
            async (_, __, h) => h.status?.() ?? [],
          ),
          define(
            "agent_compact",
            "仅当还有多步工作且旧结果占用明显时，申请在活动任务的下一轮精简较早的工具正文。保留最近一批结果和证据记录，可能损失前缀缓存。queued 不代表已经完成。",
            sessionSchema,
            async ({ sessionId }, _, h) => h.compact?.(sessionId) ?? { status: "unavailable" },
          ),
          ...(["pause", "finalize"] as const).map((mode) =>
            define(
              "agent_" + mode,
              mode === "pause"
                ? "暂停当前任务，保留证据供以后续接。"
                : "立即结束取证并取回现有材料，由你据此回答。",
              sessionSchema,
              async ({ sessionId }, _, h) => h.stop?.(sessionId, mode) ?? { status: "unavailable" },
            ),
          ),
          define(
            "send_message",
            "向本轮用户发送一条已核实的阶段结论，随后继续工作。不要发占位进度或重复结论。",
            z.strictObject({ text: z.string().trim().min(1).max(800) }),
            async ({ text }, _, h) => h.send?.(text) ?? { sent: false },
          ),
          define(
            "ask_question",
            "仅话题宽泛且记忆和语境都无法确定方向时，给出 2–5 个方向，系统编号并等待用户选择。公开主题填写 query，提问同时后台查库及联网浅查，勿再另派深研。",
            z.strictObject({
              question: z.string().trim().min(1).max(360),
              options: z.array(z.string().trim().min(1).max(100)).min(2).max(5),
              query: z
                .string()
                .trim()
                .max(300)
                .default("")
                .describe("不含私人信息的公开检索主题。仅本地或涉及隐私填空字符串"),
            }),
            async ({ question, options, query }, ctx, h) => {
              const sent = await h.send?.(question, options);
              if (!sent?.sent || !query) return sent ?? { sent: false };
              return h.delegate(
                "research",
                ["仅浅查概念和可深挖方向，先查知识库再查一手网页，简短交接，不深入：" + query],
                ctx,
                { maxToolCalls: 4, maxToolRounds: 2 },
              );
            },
            300000,
          ),
          define(
            "agent_destroy",
            "仅用户要求弃用或确认任务重复、已被替代且无独有成果时关闭续接，保留历史与证据。正常交付或低命中无需销毁。",
            sessionSchema,
            async ({ sessionId }, _context, handlers) =>
              handlers.destroy?.(sessionId) ?? { status: "unavailable" },
          ),
        ]
      : []),
  ];
}
