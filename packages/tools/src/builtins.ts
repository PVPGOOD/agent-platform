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
export interface WorkerBudgetOverrideInput {
  wallMs?: number | undefined;
  maxOutputTokens?: number | undefined;
  reasoningEffort?: "none" | "low" | "medium" | "high" | undefined;
}
export interface SubagentSpawnInput {
  tier: "fast" | "heavy";
  mode?: "sync" | "async" | "verify_silent" | undefined;
  task?: string | undefined;
  tasks?: string[] | undefined;
  toolGroups?: string[] | undefined;
  skills?: string[] | undefined;
  handoffFrom?: string | undefined;
  dependsOn?: string[] | undefined;
  pipeline?: { escalateTo: "heavy"; reason?: string | undefined } | undefined;
  initialReply?: string | undefined;
  progress?: string | undefined;
  budget?: WorkerBudgetOverrideInput | undefined;
}
export interface SubagentControlInput {
  action: "list" | "inspect" | "steer" | "pause" | "resume" | "finalize" | "cancel";
  workerId?: string | undefined;
  message?: string | undefined;
  budget?: WorkerBudgetOverrideInput | undefined;
}
export interface BuiltinToolHandlers {
  read(input: ConversationReadInput): unknown;
  subagentSpawn?(input: SubagentSpawnInput, context: ToolContext): Promise<unknown>;
  subagentControl?(input: SubagentControlInput, context: ToolContext): Promise<unknown> | unknown;
  send?(text: string, choices?: string[]): Promise<{ sent: boolean }>;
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
  const toolGroupsSchema = z
    .array(z.string().trim().min(1).max(48))
    .max(6)
    .optional()
    .describe("可选工具分组裁剪（填可用工具目录中的分组名），仅暴露子任务所需的最小工具面");
  const skillsSchema = z
    .array(z.string().trim().min(1).max(64))
    .max(4)
    .optional()
    .describe(
      "可选：为子执行器预加载的按需 Skill 或参考页列表（如 <skill> 或 <skill>/<ref.md>），预加载后零额外轮次",
    );
  const progressSchema = z
    .string()
    .trim()
    .max(280)
    .default("")
    .describe("可选：派单同时发给用户的简短说明；无需打断时填空串");
  const workerBudgetOverrideSchema = z
    .strictObject({
      wallMs: z
        .number()
        .int()
        .min(5_000)
        .max(1_800_000)
        .optional()
        .describe("可选：按当前领域/深度动态调整单任务超时毫秒数（5,000–1,800,000）"),
      maxOutputTokens: z
        .number()
        .int()
        .min(16)
        .max(131_072)
        .optional()
        .describe("可选：按场景动态调整单次生成输出 token 上限（16–131,072）"),
      reasoningEffort: z
        .enum(["none", "low", "medium", "high"])
        .optional()
        .describe("可选：按任务深度动态调整推理强度（none / low / medium / high）"),
    })
    .optional()
    .describe(
      "可选：按领域与场景深度动态微调本次子任务的超时、输出上限或思考强度（受平台安全上限约束）",
    );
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
      group: z.string().trim().min(1).max(64).optional().describe("按可见分组名查看精简参数定义"),
      query: z.string().trim().min(1).max(80).optional().describe("按名称或说明关键词过滤工具"),
      tools: z
        .array(z.string().trim().min(1).max(128))
        .min(1)
        .max(12)
        .optional()
        .describe("指定工具名或 <group>.<method> 别名获取精确参数结构"),
    })
    .strict();
  const toolCallSchema = z
    .object({
      tool: z.string().trim().min(1).max(128).describe("工具名或 <group>.<method> 别名"),
      args: z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "按目标工具签名传 JSON 对象；只传声明字段，签名含 +N 或约束不明时用 tool_discover 查询。",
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
          "在受限异步 JS 沙箱中批量编排已授权工具：通过 <group>.<method>(args) 或 call(name, args) 调用，支持 Promise.all 与内存过滤；用 print(...) 或 return 返回精简结果。",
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
  const SOFT_NUMERIC_BOUNDS: Readonly<
    Record<string, Readonly<Record<string, readonly [number, number]>>>
  > = {
    research_read: { maxChars: [500, 20_000] },
    artifact_grep: { contextLines: [0, 5], maxMatches: [1, 50] },
    artifact_read: { maxChars: [500, 24_000] },
    tool_exec: { timeoutMs: [1_000, 90_000] },
  };
  function normalizeToolCallInput(raw: unknown): unknown {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.tool === "string" && (obj.args === undefined || typeof obj.args === "object")) {
      const keys = Object.keys(obj);
      if (keys.every((k) => k === "tool" || k === "args")) return raw;
    }
    const next: Record<string, unknown> = { ...obj };
    if (typeof next.tool !== "string") {
      // Normalize drifted aliases (e.g. tool_name / toolName / name / tool_prop / tool_problem)
      // produced under FP8 quantization when a single string key clearly carries the tool name.
      const toolAliasKeys = ["tool_name", "toolName", "name"];
      let aliasKey = toolAliasKeys.find(
        (k) => typeof next[k] === "string" && String(next[k]).trim(),
      );
      if (!aliasKey) {
        const drifted = Object.keys(next).filter(
          (k) =>
            /^tool_[a-z]+$/i.test(k) &&
            k !== "tool_args" &&
            typeof next[k] === "string" &&
            /^[a-z0-9_.-]+$/i.test(String(next[k]).trim()),
        );
        if (drifted.length === 1) aliasKey = drifted[0];
      }
      if (aliasKey) {
        next.tool = next[aliasKey];
        delete next[aliasKey];
      }
    }
    const argsAliasKeys = ["tool_args", "toolArgs", "arguments", "input", "params"];
    for (const k of argsAliasKeys) {
      if (!(k in next)) continue;
      const val = next[k];
      if (next.args === undefined) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          next.args = val;
        } else if (typeof val === "string" && val.trim().startsWith("{")) {
          try {
            const parsed = JSON.parse(val) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              next.args = parsed;
            }
          } catch {
            // Leave invalid JSON string untouched so schema reports a clear error.
            continue;
          }
        }
      }
      if (
        next.args !== undefined ||
        val === undefined ||
        val === null ||
        (typeof val === "string" && !val.trim())
      ) {
        delete next[k];
      }
    }
    return next;
  }
  function clampSoftNumericInputs(name: string, raw: unknown): unknown {
    const normalized = name === "tool_call" ? normalizeToolCallInput(raw) : raw;
    const bounds = SOFT_NUMERIC_BOUNDS[name];
    if (!bounds || !normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
      return normalized;
    }
    let copy: Record<string, unknown> | undefined;
    const obj = normalized as Record<string, unknown>;
    for (const [key, [min, max]] of Object.entries(bounds)) {
      const val = obj[key];
      if (typeof val === "number" && Number.isFinite(val)) {
        const clamped = Math.max(min, Math.min(max, Math.round(val)));
        if (clamped !== val) {
          copy ??= { ...obj };
          copy[key] = clamped;
        }
      }
    }
    return copy ?? normalized;
  }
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
      idempotent:
        !name.startsWith("agent_") &&
        !name.startsWith("subagent_") &&
        name !== "send_message" &&
        name !== "ask_question",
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
        parseInput: (input) => schema.parse(clampSoftNumericInputs(name, input)),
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
      "检索本地知识库，传少量实体关键词 query，可加标签 tag、起始日期 since 或条目类型 kind。检索到入口后如需核实细节再读取原文。",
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
      "检索本会话已落盘的本地研究记录。传少量原文关键词或 URL，返回匹配摘录与来源链接；足够回答时直接使用，无需重复调用外部工具。",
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
      "仅查询当前 Agent 自身可直接调用的懒加载工具分组与参数；外部联网、GitHub、沙箱与重型检索一律直接用 subagent_spawn 派发子执行器，派单前不要先调 tool_discover。",
      toolDiscoverSchema,
      async (input, context, handlers) =>
        handlers.discoverTools ? handlers.discoverTools(input, context) : { groups: [], tools: [] },
    ),
    define(
      "tool_call",
      "按名称或 <group>.<method> 别名调用单次已授权的懒加载工具；超大结果自动落盘并返回 schema 与 artifactId。",
      toolCallSchema,
      async (input, context, handlers) =>
        handlers.callLazyTool
          ? handlers.callLazyTool(input, context)
          : { error: "Lazy tool call handler not configured" },
      120_000,
    ),
    define(
      "tool_exec",
      "在受限异步 JS 沙箱中批量编排已授权的懒加载工具，仅可调用可见目录中的 <group>.<method> 或 call(name, args)；支持 Promise.all、内存过滤和聚合；单次调用用 tool_call。",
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
            "subagent_spawn",
            "直接按能力档位（fast/heavy）与运行态（sync/async/verify_silent）派发 1–4 项子任务（无需先调用 tool_discover）；async 立即返回不阻塞主对话，支持 toolGroups 裁剪、skills 预加载、handoffFrom 交接、dependsOn 扇出汇合与 pipeline 自动接力。",
            z
              .object({
                tier: z
                  .enum(["fast", "heavy"])
                  .describe(
                    "执行器能力档位：fast（低温度轻量高速纯事实执行器，只做客观采集与提纯，不做主观评价或打分）或 heavy（深度推理、复杂根因定位与代码变更验证）",
                  ),
                mode: z
                  .enum(["sync", "async", "verify_silent"])
                  .default("sync")
                  .describe(
                    "运行态：sync（仅限预计数秒内完成的单点快查，同步等待）；async（多对象/长耗时/深挖任务首选：立即结束本轮释放对话，后台运行期间平台按状态机自动发 [subagent_event:progress] 让你决定回复或沉默，完成后自动以 [subagent_event:complete] 唤醒你交付最终答复）；verify_silent（先答后验静默校对）",
                  ),
                task: z
                  .string()
                  .trim()
                  .min(1)
                  .max(4000)
                  .optional()
                  .describe("单项子任务目标与验收要点（与 tasks 二选一）"),
                tasks: z
                  .array(z.string().trim().min(1).max(4000))
                  .min(1)
                  .max(4)
                  .optional()
                  .describe(
                    "1–4 项互斥并行子任务（单次调用即可并发派发，仅占 1 轮；多个独立目标/仓库/URL 时拆成多项并行，与 task 二选一）",
                  ),
                toolGroups: toolGroupsSchema,
                skills: skillsSchema,
                handoffFrom: z
                  .uuid()
                  .optional()
                  .describe("可选：承接前序子任务（workerId 或 sessionId）的证据包"),
                dependsOn: z
                  .array(z.uuid())
                  .min(1)
                  .max(4)
                  .optional()
                  .describe("可选：等待多个上游异步 workerId 全部完成后再汇合执行"),
                pipeline: z
                  .strictObject({
                    escalateTo: z.literal("heavy"),
                    reason: z.string().trim().min(1).max(300).optional(),
                  })
                  .optional()
                  .describe(
                    "可选：仅用于单项任务（task）从 fast 自动接力到 heavy；多目标并行 tasks 采集后直接交回主代理全局综合（或用 dependsOn 汇合至单个 heavy），不叠加 pipeline",
                  ),
                initialReply: z
                  .string()
                  .trim()
                  .min(1)
                  .max(400)
                  .optional()
                  .describe(
                    "可选：verify_silent 模式下用 1–2 句精炼记录待核实的核心结论要点（≤150 字，切勿把完整长回复提前写进参数里）",
                  ),
                progress: progressSchema,
                budget: workerBudgetOverrideSchema,
              })
              .strict()
              .refine(
                (v) => Boolean(v.task) || Boolean(v.tasks?.length),
                "必须提供 task 或 tasks 中的至少一项",
              ),
            async (input, context, handlers) =>
              handlers.subagentSpawn
                ? handlers.subagentSpawn(input, context)
                : { status: "unavailable" },
            1_800_000,
          ),
          define(
            "subagent_control",
            "管理当前会话中的后台子任务：list（查看状态）、inspect（查详情/证据）、steer（运行中纠偏补充）、pause（暂停保留检查点）、resume（续接并可选微调预算）、finalize（按已有证据提前收尾）、cancel（中止取消）。",
            z
              .object({
                action: z.enum([
                  "list",
                  "inspect",
                  "steer",
                  "pause",
                  "resume",
                  "finalize",
                  "cancel",
                ]),
                workerId: z
                  .string()
                  .trim()
                  .min(4)
                  .max(64)
                  .optional()
                  .describe("目标子任务 workerId 或前 8 位前缀；仅 1 个候选任务时可省略"),
                message: z
                  .string()
                  .trim()
                  .min(1)
                  .max(2000)
                  .optional()
                  .describe("steer 或 resume 时注入的自然语言补充/纠偏指令"),
                budget: workerBudgetOverrideSchema,
              })
              .strict(),
            async (input, context, handlers) =>
              handlers.subagentControl
                ? handlers.subagentControl(input, context)
                : { status: "unavailable" },
          ),
          define(
            "send_message",
            "向本轮用户发送一条已核实的阶段结论，随后继续工作。不要发占位进度或重复结论。",
            z.strictObject({ text: z.string().trim().min(1).max(800) }),
            async ({ text }, _, h) => h.send?.(text) ?? { sent: false },
          ),
          define(
            "ask_question",
            "仅话题宽泛且记忆和语境都无法确定方向时，给出 2–5 个方向，系统编号并等待用户选择。公开主题可填 query 触发后台快速背景预查。",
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
              return h.subagentSpawn
                ? h.subagentSpawn(
                    {
                      tier: "fast",
                      mode: "sync",
                      tasks: ["快速背景预查并简短交接（浅查即可，无需深挖）：" + query],
                      budget: { wallMs: 30_000, reasoningEffort: "none" },
                    },
                    ctx,
                  )
                : { status: "unavailable" };
            },
            1_800_000,
          ),
        ]
      : []),
  ];
}
