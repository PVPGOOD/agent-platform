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
  const skillsReadSchema = z
    .object({
      names: z
        .array(z.string().trim().min(1).max(128))
        .min(1)
        .max(6)
        .describe("要按需读取的 Skill 或参考文档名称列表（建议单次 1–4 项，最多 6 项）"),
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
        .describe("精简槽位名，如 称呼、沟通雷点、技术栈、话题：缓存方案"),
      content: z.string().trim().min(1).max(500).describe("事实或偏好简述，不保存密钥或凭据"),
      horizon: z
        .enum(["short", "medium", "long"])
        .optional()
        .describe("可选时效档位：short（短期状态）/ medium（中期阶段）/ long（长期偏好与画像）"),
      activation: z
        .enum(["global", "contextual"])
        .optional()
        .describe(
          "可选加载方式：global（称呼/沟通偏好/雷点/人设覆盖规则，任意话题直接生效）/ contextual（饮品/音乐/项目等按需读取）",
        ),
      tags: z
        .array(z.string().trim().min(1).max(24))
        .max(6)
        .optional()
        .describe("可选 2–5 个检索标签关键词"),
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
        .describe(
          "按需精准读取 memoryIndex 中的记忆槽位名或标签列表（如 ['饮品与咖啡', '项目与技术栈']）；类似 skills_read，回答或派发调研前优先按需读取相关槽位",
        ),
      query: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "检索关键词（支持空格分隔多词，匹配记忆槽位、标签、内容与归档原文），留空返回最近记忆",
        ),
      speaker: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe("可选：按发言人昵称或 ID 过滤记忆与归档原文"),
      kind: z
        .enum(["profile", "preference", "summary", "background", "consensus", "decision"])
        .optional()
        .describe("可选：按记忆类型过滤（如 summary 查被压缩的历史讨论摘要）"),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按 Asia/Shanghai 本地日期精确筛选（YYYY-MM-DD）"),
      startDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按日期区间起始日筛选（YYYY-MM-DD）"),
      endDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("可选：按日期区间结束日筛选（YYYY-MM-DD）"),
      includeArchive: z
        .boolean()
        .default(true)
        .describe("是否同时回查归档聊天原文及被压缩摘要关联的原始消息区间（重记忆）"),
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
        .describe(
          "要派发的子任务列表（1–4 项并发执行）。做多渠道/同领域对比扩源时，可在第 1 轮摸底后并发派发 2–3 个正交互斥的 research 子任务（每项写清专属渠道/对比维度并跳过已查领域，严禁重复搜索相同主题）",
        ),
      maxToolCalls: z
        .number()
        .int()
        .min(2)
        .max(40)
        .optional()
        .describe(
          "可选：按任务复杂度动态填写单个子任务的工具调用预算（易发散的开放网页搜索/单点查询建议填紧凑预算 4–8 次以防发散；明确范围的多仓库汇总、多项目对比或复杂并行代码分析可大方给 12–30 次；受平台硬上限约束，不可突破）",
        ),
      maxToolRounds: z
        .number()
        .int()
        .min(1)
        .max(18)
        .optional()
        .describe("可选：按任务复杂度动态填写单个子任务的工具轮次预算（受平台硬上限约束）"),
    })
    .strict();
  const researchSearchSchema = z
    .object({
      query: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("检索关键词（支持空格分隔多词匹配标题、检索词、URL 与落盘正文）"),
      url: z.string().trim().min(1).max(300).optional().describe("可选：按来源 URL 子串过滤"),
      tool: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .optional()
        .describe("可选：按来源工具名过滤（如 web_search、web_fetch、info_digest）"),
      conversationOnly: z
        .boolean()
        .default(true)
        .describe("严格隔离当前会话的研究记录（防跨会话上下文泄露，始终仅检索本会话）"),
      limit: z.number().int().min(1).max(20).default(8).describe("最多返回记录条数，默认 8"),
    })
    .strict();
  const researchReadSchema = z
    .object({
      recordId: z
        .string()
        .trim()
        .min(1)
        .max(80)
        .describe(
          "本会话的本地研究记录 ID（来自 research_search 或 research 子 Agent 返回的 recordId）",
        ),
      jsonPath: z
        .string()
        .trim()
        .max(200)
        .optional()
        .describe("可选 JSON 路径（如 results[0].content、content、items），只读指定字段"),
      grep: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .optional()
        .describe("可选关键词定位（忽略大小写），直接返回匹配行及前后上下文，避免反复翻页"),
      startLine: z.number().int().min(1).default(1).describe("起始行号（从 1 开始），默认 1"),
      endLine: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("结束行号（默认 startLine+119，单次最多 200 行）"),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(20_000)
        .default(10_000)
        .describe("单次最大返回字符数，默认 10000"),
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
        .describe("结束行号（默认 startLine+249，单次最多 500 行）"),
      maxChars: z
        .number()
        .int()
        .min(500)
        .max(32_000)
        .default(16_000)
        .describe("单次最大返回字符数，默认 16000（最高 32000）"),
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
      "读取或检索当前会话永久落盘的原始消息（支持 latest 最近 / earliest 最早、按某一天 date 或日期区间 startDate~endDate、发言人 sender、正文关键词 query 自由组合筛选）。不能查询其他会话。",
      readSchema,
      async (input, _context, handlers) => handlers.read(input),
    ),
    define(
      "memory_save",
      "静默保存或更新本会话的长期/短期记忆（适用于用户明确要求记住，或表达了明确的沟通偏好/雷点/人设风格覆盖要求、称呼、忌口、维护项目等稳定个人偏好；静默写入，无需刻意播报）。仅限当前发言人或当前会话，禁止保存密码/密钥。",
      memorySaveSchema,
      async (input, context, handlers) =>
        handlers.saveMemory
          ? handlers.saveMemory(input, context)
          : { saved: false, reason: "Memory save handler not configured" },
    ),
    define(
      "memory_recall",
      "回查本会话的记忆（用户长记忆、结构化 Compact 群短记忆摘要、群话题与历史议题）并联动拉回对应归档原文（重记忆）。支持按关键词、发言人、记忆类型或日期筛选；当上下文已压缩或用户追问之前聊过的细节、某人观点时主动调用。",
      memoryRecallSchema,
      async (input, context, handlers) =>
        handlers.recallMemory
          ? handlers.recallMemory(input, context)
          : { memories: [], archive: [] },
    ),
    define(
      "research_search",
      "二次检索当前会话永久落盘的本地研究资料库（保存了本会话中 research 子 Agent 历次联网搜索、网页抓取、资讯速览与 GitHub 调研的完整原文，严格按会话隔离不跨群泄露）。群友追问本会话之前查过的细节、参数或原文时，优先先查本地库，命中后用 research_read（支持 grep 关键词定位）读原文，无需重复联网。",
      researchSearchSchema,
      async (input, context, handlers) =>
        handlers.searchResearch ? handlers.searchResearch(input, context) : { records: [] },
    ),
    define(
      "research_read",
      "按 recordId 读取本会话本地永久落盘的调研原文（支持 grep 关键词精准定位、jsonPath 字段提取或行号区间分段读取），用于二次核对具体参数、原文摘录、链接与细节。",
      researchReadSchema,
      async (input, context, handlers) =>
        handlers.readResearch
          ? handlers.readResearch(input, context)
          : { error: "Research read handler not configured" },
    ),
    define(
      "skills_read",
      "按名称按需读取当前 Agent 可用的专项 Skill 指引或参考手册（传入 `<skill-name>` 读取主文档；主文档列出的参考手册用 `<skill-name>/<ref.md>` 深读，已在上下文中直接沿用）。仅在遇到对应场景需要专项方法时调用。",
      skillsReadSchema,
      async (input, context, handlers) =>
        handlers.readSkills
          ? handlers.readSkills(input, context)
          : { error: "Skills read handler not configured" },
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
            "将外部深度调研或本地工作区仓库分析/编程与开 PR 派发给专职子 Agent（单次调用可将 1 至 4 个彼此独立的子任务放进 tasks 数组并行执行；同一目标/同一组织只放 1 个 task，勿拆成重叠子任务重复拉取列表。可按任务复杂度动态填写 maxToolCalls / maxToolRounds 预算：易发散的开放搜索给紧凑预算尽早收敛，明确范围的多仓汇总或深度代码分析给充足预算一次拿齐）。模板：research（全部联网搜索、网页原文抓取、社区现成思路/案例检索、资讯/维基速览、GitHub 公开 API 轻检索与多仓概览，全部联网结果自动落盘到本地供后续 research_search/research_read 二次检索）；coding（在宿主机受控工作目录或隔离 Alpine 容器内拉取与更新 GitHub 仓库、完整阅读项目架构与源码、深度分析近期 git diff 具体改动与 commit 提交时间/频率/作者、编写 PoC 验证代码、修改源码、跑构建测试、git 切分支提交推送并创建 GitHub PR）。派单时写清目标、已知链接/仓库/工作区路径与用户关心的重点，不传递无关私密信息。",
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
