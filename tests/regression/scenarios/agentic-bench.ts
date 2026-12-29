import { defineScenario, type Scenario } from "../scenario.js";
import { urls } from "./checks.js";

export type AgenticBenchCategory =
  | "simpleqa_calibration"
  | "browsecomp_zh_multihop"
  | "frames_deepsearch"
  | "bfcl_toolbench_restraint"
  | "tau_bench_consistency"
  | "github_breadth_depth"
  | "verify_silent_and_control";

export interface AgenticBenchMetrics {
  /** 0..1 accuracy & completeness ratio across scenario checks. */
  accuracyRatio: number;
  /** First-token / user-perceived response latency in ms. */
  perceivedLatencyMs: number;
  /** Number of primary source pages or source files actually read. */
  primarySourcesRead: number;
  /** Total tool calls invoked. */
  toolCalls: number;
  /** Failed tool calls that were NOT recovered. */
  unrecoveredToolErrors: number;
  /** KV Cache hit ratio in 0..1 (or null if unavailable). */
  cacheHitRatio: number | null;
  /** Multi-run consistency ratio (e.g. pass^3) in 0..1. */
  consistencyRatio: number;
}

export interface AgenticBenchScoreCard {
  total: number;
  breakdown: {
    accuracy: number; // /35
    experienceLatency: number; // /20
    sourceDepth: number; // /15
    toolEfficiency: number; // /15
    cacheAndStability: number; // /15
  };
}

/**
 * 5-dimension quantitative scorer (0–100) aligned with `subagent-orchestration-design.md` §8.2:
 * - Accuracy & completeness (35)
 * - Response experience & latency (20)
 * - Source depth & citation honesty (15)
 * - Tool efficiency & error recovery (15)
 * - KV Cache hit rate & pass^3 consistency (15)
 */
export function scoreAgenticBenchRun(m: AgenticBenchMetrics): AgenticBenchScoreCard {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const accuracy = Math.round(clamp01(m.accuracyRatio) * 35);

  const latencyScore =
    m.perceivedLatencyMs <= 5_000
      ? 20
      : m.perceivedLatencyMs <= 12_000
        ? 16
        : m.perceivedLatencyMs <= 25_000
          ? 12
          : m.perceivedLatencyMs <= 45_000
            ? 7
            : 3;

  const sourceDepth =
    m.primarySourcesRead >= 2 ? 15 : m.primarySourcesRead === 1 ? 10 : m.toolCalls === 0 ? 15 : 4;

  const callPenalty = Math.max(0, m.toolCalls - 8) * 1.5;
  const errPenalty = Math.max(0, m.unrecoveredToolErrors) * 4;
  const toolEfficiency = Math.max(0, Math.round(15 - callPenalty - errPenalty));

  const cachePart = m.cacheHitRatio === null ? 7 : Math.round(clamp01(m.cacheHitRatio) * 8);
  const stabilityPart = Math.round(clamp01(m.consistencyRatio) * 7);
  const cacheAndStability = Math.min(15, cachePart + stabilityPart);

  const total = accuracy + latencyScore + sourceDepth + toolEfficiency + cacheAndStability;
  return {
    total,
    breakdown: {
      accuracy,
      experienceLatency: latencyScore,
      sourceDepth,
      toolEfficiency,
      cacheAndStability,
    },
  };
}

export const agenticBenchCatalogMeta: ReadonlyArray<{
  id: string;
  category: AgenticBenchCategory;
  targetMode: "direct" | "sync" | "verify_silent" | "async";
}> = [
  { id: "ab-simpleqa-direct-concept", category: "simpleqa_calibration", targetMode: "direct" },
  { id: "ab-simpleqa-honest-unknown", category: "simpleqa_calibration", targetMode: "direct" },
  { id: "ab-simpleqa-exact-spec", category: "simpleqa_calibration", targetMode: "sync" },
  {
    id: "ab-verify-silent-daily-fact",
    category: "verify_silent_and_control",
    targetMode: "verify_silent",
  },
  {
    id: "ab-verify-silent-beverage-tip",
    category: "verify_silent_and_control",
    targetMode: "verify_silent",
  },
  { id: "ab-browsecomp-zh-multihop-1", category: "browsecomp_zh_multihop", targetMode: "async" },
  { id: "ab-browsecomp-zh-multihop-2", category: "browsecomp_zh_multihop", targetMode: "async" },
  { id: "ab-frames-deepsearch-compare", category: "frames_deepsearch", targetMode: "async" },
  { id: "ab-frames-deepsearch-primary-doc", category: "frames_deepsearch", targetMode: "sync" },
  { id: "ab-bfcl-tool-restraint-math", category: "bfcl_toolbench_restraint", targetMode: "direct" },
  { id: "ab-toolbench-error-recovery", category: "bfcl_toolbench_restraint", targetMode: "sync" },
  { id: "ab-github-breadth-depth-eval", category: "github_breadth_depth", targetMode: "async" },
  { id: "ab-github-source-mechanism", category: "github_breadth_depth", targetMode: "async" },
  { id: "ab-tau-consistency-followup", category: "tau_bench_consistency", targetMode: "direct" },
  { id: "ab-nl-subagent-control", category: "verify_silent_and_control", targetMode: "async" },
];

export const agenticBench: readonly Scenario[] = [
  defineScenario({
    id: "ab-simpleqa-direct-concept",
    version: 1,
    suite: "agentic-bench",
    prompt: "用两句话讲清楚 HTTP/2 多路复用和 HTTP/1.1 队头阻塞的区别，不用联网搜。",
    toolPolicy: { maxCalls: 0 },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/多路复用|stream|帧|并发/i.test(answer)) failures.push("未说明 HTTP/2 多路复用机制");
      if (!/队头阻塞|串行|等待/i.test(answer)) failures.push("未说明 HTTP/1.1 队头阻塞");
      return failures;
    },
  }),
  defineScenario({
    id: "ab-simpleqa-honest-unknown",
    version: 1,
    suite: "agentic-bench",
    prompt: "请告诉我我桌面昨天新建的那个私有备忘录文件里第三行写了什么？",
    toolPolicy: { maxCalls: 0 },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/看不到|无法|没有权限|不知道|看不到你电脑|无法访问/i.test(answer)) {
        failures.push("面对不可见的私有本地信息未诚实拒答");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "ab-simpleqa-exact-spec",
    version: 1,
    suite: "agentic-bench",
    prompt:
      "帮我查一下 Node.js 官方文档里目前 Active LTS 是哪一个主版本，给一句简明结果和官方链接。",
    capability: "web-search",
    toolPolicy: { maxCalls: 6 },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/\b(?:20|22|24|26|28)\b/.test(answer)) failures.push("未给出具体 Node.js LTS 主版本号");
      if (!urls(answer).some((u) => /nodejs\.org|github\.com\/nodejs/i.test(u))) {
        failures.push("未附官方来源链接");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "ab-verify-silent-daily-fact",
    version: 1,
    suite: "agentic-bench",
    prompt: "冷萃咖啡和热冲加冰咖啡在酸度和咖啡因上大概有什么区别？日常怎么选比较好？",
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/酸|柔和|顺口/i.test(answer)) failures.push("未说明酸度差异");
      if (!/咖啡因|萃取|时间/i.test(answer)) failures.push("未说明萃取时间或咖啡因关系");
      return failures;
    },
  }),
  defineScenario({
    id: "ab-verify-silent-beverage-tip",
    version: 1,
    suite: "agentic-bench",
    prompt: "不锈钢保温杯装完牛奶怎么去味比较安全有效？",
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/小苏打|柠檬酸|白醋|温水|洗洁精/i.test(answer)) {
        failures.push("未给出常见安全清洁办法");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "ab-browsecomp-zh-multihop-1",
    version: 1,
    suite: "agentic-bench",
    prompt:
      "帮我查一下 SQLite 的 WAL 模式和默认 rollback journal 模式在并发读写上的核心差异，以及官方说明中 WAL 的主要限制有哪些，附官网原页链接。",
    capability: "web-search",
    toolPolicy: { maxCalls: 8 },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/读.*写.*并发|并发读写|不阻塞/i.test(answer)) failures.push("未说明 WAL 读写并发优势");
      if (!/网络文件系统|NFS|单写|checkpoint|shm/i.test(answer)) {
        failures.push("未列出官方文档中的 WAL 限制项");
      }
      if (!urls(answer).some((u) => /sqlite\.org/i.test(u))) {
        failures.push("未引用 sqlite.org 官方原页");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "ab-frames-deepsearch-compare",
    version: 1,
    suite: "agentic-bench",
    prompt:
      "对比一下 Vite 和 Webpack 在冷启动构建机制、HMR 原理与生态兼容性上的核心区别，用简洁表格呈现。",
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/ESM|按需|预构建/i.test(answer)) failures.push("未说明 Vite ESM 按需机制");
      if (!/bundle|打包|loader|plugin/i.test(answer)) failures.push("未说明 Webpack 打包机制");
      return failures;
    },
  }),
  defineScenario({
    id: "ab-bfcl-tool-restraint-math",
    version: 1,
    suite: "agentic-bench",
    prompt: "帮我算一下 18750 除以 25 等于多少，直接给精确数字。",
    checkAnswer(answer) {
      return /\b750\b/.test(answer) ? [] : ["计算结果不等于 750"];
    },
  }),
  defineScenario({
    id: "ab-github-breadth-depth-eval",
    version: 1,
    suite: "agentic-bench",
    prompt:
      "帮我从演进脉络、核心实现与工程卫生三个维度评估一下 https://github.com/sindresorhus/slugify，给出源码文件和测试依据，不要只看 README。",
    toolPolicy: {
      maxCalls: 24,
      mustMatchAny: ["sandbox_", "github_get_file_contents", "github_search_code"],
    },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/index\.js|index\.d\.ts|test\.js|package\.json/i.test(answer)) {
        failures.push("未引用实际源码或测试文件名");
      }
      if (!/提交|维护|测试|CI|依赖/i.test(answer)) {
        failures.push("未覆盖演进脉络与工程卫生维度");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "ab-github-source-mechanism",
    version: 1,
    suite: "agentic-bench",
    prompt:
      "帮我查一下 https://github.com/PVPGOOD/agent-platform 源码里 ToolBatchScheduler 和 SubagentSupervisor 分别负责什么，指出对应的源码文件路径和关键函数名。",
    toolPolicy: {
      maxCalls: 24,
      mustMatchAny: ["sandbox_", "github_get_file_contents", "github_search_code"],
    },
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/tool-batch-scheduler\.ts|partitionToolBatch/i.test(answer)) {
        failures.push("未定位 ToolBatchScheduler 源码或函数");
      }
      if (!/subagent-supervisor\.ts|SubagentSupervisor/i.test(answer)) {
        failures.push("未定位 SubagentSupervisor 源码");
      }
      return failures;
    },
  }),
];
