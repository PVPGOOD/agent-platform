import { subagentPolicy } from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import {
  ExtensionToolExecutionError,
  ExtensionToolValidationError,
  isLazyToolEntry,
  MCP_ALWAYS_OFFLOAD_MIN_CHARS,
  MCP_OFFLOAD_THRESHOLD_CHARS,
  PayloadRefTable,
  ToolArtifactStore,
  ToolPolicyError,
  ToolReply,
  type MaybeOffloadOptions,
  type RawToolArtifact,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import { z } from "zod";
import { ExecutionBudgetError, type TraceSink } from "./runner.js";

const MAX_SUBAGENT_RETURN_CHARS = 12_000;
const TOOL_EXEC_INLINE_THRESHOLD_CHARS = 8_000;

export function isMcpOffloadTool(toolName: string, entry?: ToolCatalogEntry): boolean {
  if (toolName === "tool_exec") return true;
  if (!entry) return false;
  return isLazyToolEntry(entry);
}

export function mcpOffloadOptions(
  toolName: string,
  entry?: ToolCatalogEntry,
  args?: unknown,
): MaybeOffloadOptions | undefined {
  const category = entry?.contract.category;
  // Script output has already been filtered by the worker. Keep useful summaries inline to avoid artifact_read churn.
  if (toolName === "tool_exec") return { thresholdChars: TOOL_EXEC_INLINE_THRESHOLD_CHARS };
  if (category === "research" || category === "sandbox") {
    return {
      thresholdChars: MCP_ALWAYS_OFFLOAD_MIN_CHARS,
      offloadLargeCollections: true,
      alwaysOffload: true,
      ...(toolName === "web_fetch" &&
      args &&
      typeof args === "object" &&
      "focus" in args &&
      typeof args.focus === "string"
        ? { webFocus: args.focus }
        : {}),
    };
  }
  if (category === "external") {
    // External admin/ops MCP tools return compact structured JSON; keep <=8k inline to cut artifact_read churn.
    return {
      thresholdChars: TOOL_EXEC_INLINE_THRESHOLD_CHARS,
    };
  }
  if (isMcpOffloadTool(toolName, entry)) {
    return {
      thresholdChars: MCP_OFFLOAD_THRESHOLD_CHARS,
    };
  }
  return undefined;
}

const SKIP_OFFLOAD_TOOLS = new Set(["skills_read", "agent_delegate", "agent_resume"]);

const SKIP_REF_COMPACT_TOOLS = new Set([
  "skills_read",
  "agent_delegate",
  "agent_resume",
  "tool_discover",
  "tool_call",
  "math_calculate",
]);

function redactErrorText(raw: string, maxChars = 180): string {
  return raw
    .replace(/(?:Bearer|token|key|secret|password)\s*[:=]?\s*\S+/gi, "[REDACTED]")
    .replace(/https?:\/\/[^/\s]+@[^\s]+/gi, "[REDACTED_URL]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

export function sanitizeToolError(error: unknown): string {
  if (error instanceof ToolPolicyError || error instanceof ExecutionBudgetError) {
    return error.message;
  }
  const zodError =
    error instanceof z.ZodError
      ? error
      : error instanceof Error && error.cause instanceof z.ZodError
        ? error.cause
        : null;
  if (zodError) {
    const summary = zodError.issues
      .slice(0, 2)
      .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    const sigMatch =
      error instanceof Error ? /（期望参数：[^）]+）/.exec(error.message ?? "") : null;
    const suffix = sigMatch ? sigMatch[0] : "";
    return `工具参数校验失败：${summary}${suffix}`.slice(0, 260);
  }
  const extValidationError =
    error instanceof ExtensionToolValidationError
      ? error
      : error instanceof Error && error.cause instanceof ExtensionToolValidationError
        ? error.cause
        : null;
  if (extValidationError) {
    const sigMatch =
      error instanceof Error ? /（期望参数：[^）]+）/.exec(error.message ?? "") : null;
    const suffix = sigMatch ? sigMatch[0] : "";
    return `工具参数校验失败：${redactErrorText(extValidationError.message, 160)}${suffix}`.slice(
      0,
      260,
    );
  }
  if (error instanceof ExtensionToolExecutionError) {
    const raw = error.message ?? "";
    if (/timed?\s*out|ETIMEDOUT|AbortError|timeout/i.test(raw)) {
      return "工具请求超时，请更换来源、缩小范围或如实记录缺口";
    }
    if (/\bfetch failed\b|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(raw)) {
      return "远端服务连接失败，请稍后重试或改用其他来源";
    }
    return redactErrorText(raw, 220) || "工具执行返回错误";
  }
  if (error instanceof Error) {
    const raw = error.message ?? "";
    const code = (error as { code?: unknown }).code;
    if (
      (code === "ENOENT" && /docker/i.test(raw)) ||
      /spawn\s+docker\s+ENOENT|docker.*not\s+found|cannot connect to the docker daemon/i.test(raw)
    ) {
      return "容器沙箱不可用：宿主机未安装或未启动 Docker，请勿重复尝试沙箱命令并如实告知用户";
    }
    if (/timed?\s*out|ETIMEDOUT|AbortError|timeout/i.test(raw)) {
      return "工具请求超时，请更换来源、缩小范围或如实记录缺口";
    }
    if (/Host fetch response exceeds limit/i.test(raw)) {
      return "目标响应超过大小上限（可能为大型文件/PDF），请勿重复抓取该直链，改用网页版或摘要来源";
    }
    if (/未检测到本机.*无头浏览器/i.test(raw)) {
      return "当前运行环境未安装无头浏览器，不支持 mode=browser，请改用 HTTP 静态抓取或其他来源";
    }
    if (/\bfetch failed\b|ECONNREFUSED|ENOTFOUND|ECONNRESET/i.test(raw)) {
      return "远端网络连接失败，请稍后重试或改用其他来源";
    }
    const httpMatch = /\b(?:HTTP|status(?:\s+code)?)\s*[:=]?\s*(4\d\d|5\d\d)\b/i.exec(raw);
    if (httpMatch) {
      return `远端接口返回 HTTP ${httpMatch[1]}，请改用其他来源或跳过该目标`;
    }
    if (
      /^解压失败|未找到|找不到|不存在|无效的|沙箱|路径|分支|不能包含|不支持|上限|截断|脚本|jsonPath|artifactId|recordId|Division by zero|Non-finite/i.test(
        raw,
      )
    ) {
      return redactErrorText(raw, 180);
    }
  }
  return "工具参数不合法或执行失败";
}

export function clampSubagentOutput(output: string): string {
  if (output.length <= MAX_SUBAGENT_RETURN_CHARS) return output;
  const head = output.slice(0, MAX_SUBAGENT_RETURN_CHARS - 600);
  const tail = output.slice(-450);
  return `${head}\n...(子任务报告过长已裁剪，如需原始细节请调用 research_search / research_read 回查本地落盘记录)...\n${tail}`;
}

export function shouldArchiveResearchTool(
  agentId: string,
  toolName: string,
  catalog: readonly ToolCatalogEntry[],
): boolean {
  const entry = catalog.find((item) => item.contract.name === toolName);
  if (!entry) return false;
  if (entry.contract.archiveResult === true) return true;
  if (entry.contract.archiveResult === false) return false;
  return Boolean(entry.assigned && subagentPolicy(agentId)?.archiveAssignedResults);
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const entries = Object.keys(obj)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`);
  return `{${entries.join(",")}}`;
}

// Structured file operations can change workspace state independently of shell permissions.
const fileMutations = new Set(["sandbox_patch_file", "sandbox_write_file", "sandbox_import_file"]);

export function readCacheKey(
  toolName: string,
  args: unknown,
  contract?: ToolCatalogEntry["contract"],
): string | null {
  if (!contract) return null;
  if (
    contract.category === "builtin" ||
    contract.category === "platform" ||
    toolName === "sandbox_status" ||
    fileMutations.has(toolName)
  ) {
    return null;
  }
  if (toolName === "sandbox_git_prepare") {
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const rec = args as Record<string, unknown>;
      if (rec.branch) return null;
      return `${toolName}:${stableJson(rec)}`;
    }
    return null;
  }
  if (contract.risk !== "read" || contract.sideEffects) return null;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const rec = { ...(args as Record<string, unknown>) };
    const rawUrl = rec.url;
    if (typeof rawUrl === "string") {
      try {
        const parsed = new URL(rawUrl.trim());
        parsed.hash = "";
        rec.url = parsed.href;
      } catch {
        rec.url = rawUrl.trim();
      }
    }
    return `${toolName}:${stableJson(rec)}`;
  }
  return `${toolName}:${stableJson(args)}`;
}

export function invalidatesWorkspaceCache(
  toolName: string,
  args: unknown,
  contract?: ToolCatalogEntry["contract"],
): boolean {
  if (!contract) return false;
  if (toolName === "sandbox_git_prepare") {
    return Boolean(
      args &&
      typeof args === "object" &&
      !Array.isArray(args) &&
      (args as Record<string, unknown>).branch,
    );
  }
  return (
    contract.category === "sandbox" &&
    (fileMutations.has(toolName) || contract.risk !== "read" || contract.sideEffects)
  );
}

export interface ProcessToolResultParams {
  store: PlatformStore;
  artifacts: ToolArtifactStore;
  catalog: readonly ToolCatalogEntry[];
  agentId: string;
  agentAllowedTools: readonly string[];
  conversationKey: string;
  runId: string;
  toolName: string;
  args: unknown;
  rawResult: unknown;
  skipOffload?: boolean | undefined;
  refTable?: PayloadRefTable | undefined;
  trace: TraceSink;
}

export interface ProcessedToolResult {
  nodeOutput: unknown;
  modelPayload: unknown;
  rawCleanResult: unknown;
  archivedRecordId?: string | undefined;
}

/**
 * Separates transient attachments and raw artifacts, persists research records,
 * and offloads MCP/large payloads to disk with noise-stripped JSON schemas.
 */
export function processToolResult(params: ProcessToolResultParams): ProcessedToolResult {
  const {
    store,
    artifacts,
    catalog,
    agentId,
    agentAllowedTools,
    conversationKey,
    runId,
    toolName,
    args,
    rawResult,
    skipOffload,
    refTable,
    trace,
  } = params;

  if (rawResult instanceof ToolReply) {
    return {
      nodeOutput: { mode: rawResult.mode, text: rawResult.text },
      modelPayload: rawResult,
      rawCleanResult: rawResult,
    };
  }

  let modelAttachments: unknown;
  let rawArtifact: RawToolArtifact | undefined;
  let cleanResult = rawResult;
  if (
    rawResult &&
    typeof rawResult === "object" &&
    !Array.isArray(rawResult) &&
    ("__modelAttachments" in rawResult || "__rawArtifact" in rawResult)
  ) {
    const obj = { ...(rawResult as Record<string, unknown>) };
    if (Array.isArray(obj.__modelAttachments)) {
      modelAttachments = obj.__modelAttachments;
      delete obj.__modelAttachments;
    }
    if (
      obj.__rawArtifact &&
      typeof obj.__rawArtifact === "object" &&
      !Array.isArray(obj.__rawArtifact) &&
      typeof (obj.__rawArtifact as Record<string, unknown>).rawText === "string"
    ) {
      rawArtifact = obj.__rawArtifact as RawToolArtifact;
      delete obj.__rawArtifact;
    }
    cleanResult = obj;
  }

  const canOffload =
    !skipOffload &&
    !SKIP_OFFLOAD_TOOLS.has(toolName) &&
    agentAllowedTools.includes("artifact_read");
  const rawMeta = rawArtifact && canOffload ? artifacts.saveRaw(toolName, rawArtifact) : null;
  if (rawMeta && rawArtifact) {
    trace(
      "tool.raw_archived",
      JSON.stringify({
        tool: toolName,
        rawArtifactId: rawMeta.artifactId,
        rawBytes: rawArtifact.rawBytes,
        lines: rawMeta.lines,
      }),
    );
  }

  let archivedRecordId: string | undefined;
  if (shouldArchiveResearchTool(agentId, toolName, catalog)) {
    const record = store.research.record({
      conversationKey,
      runId,
      tool: toolName,
      args,
      result: cleanResult,
    });
    archivedRecordId = record.recordId;
    trace(
      "research.archived",
      JSON.stringify({
        recordId: record.recordId,
        tool: toolName,
        bytes: record.bytes,
        urls: record.urls.slice(0, 5),
      }),
    );
  }

  const entry = catalog.find((item) => item.contract.name === toolName);
  const offloadOpts = mcpOffloadOptions(toolName, entry, args);
  const offloaded = canOffload ? artifacts.maybeOffload(toolName, cleanResult, offloadOpts) : null;
  if (offloaded) {
    trace(
      "tool.offloaded",
      JSON.stringify({
        tool: toolName,
        artifactId: offloaded.artifactId,
        bytes: offloaded.bytes,
        lines: offloaded.lines,
      }),
    );
  }

  const nodeOutput = archivedRecordId
    ? { recordId: archivedRecordId, result: cleanResult }
    : cleanResult;
  const resultForModel = offloaded ?? cleanResult;
  const wrapped = archivedRecordId
    ? { recordId: archivedRecordId, archivedLocally: true, result: resultForModel }
    : resultForModel;
  const payload =
    rawMeta && rawArtifact
      ? {
          ...(wrapped as object),
          rawArtifactId: rawMeta.artifactId,
          rawBytes: rawArtifact.rawBytes,
        }
      : wrapped;
  const compactedPayload =
    refTable && !SKIP_REF_COMPACT_TOOLS.has(toolName) ? refTable.compact(payload) : payload;

  return {
    nodeOutput,
    modelPayload: modelAttachments
      ? { ...(compactedPayload as Record<string, unknown>), __modelAttachments: modelAttachments }
      : compactedPayload,
    rawCleanResult: cleanResult,
    archivedRecordId,
  };
}
