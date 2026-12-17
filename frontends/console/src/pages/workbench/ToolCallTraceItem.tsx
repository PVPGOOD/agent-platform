import { BookOpen, ChevronRight, FileText } from "lucide-react";
import type { ExecutionNodeView } from "@agent-platform/api-contracts";
import { formatDuration } from "../../lib/format.js";

const MAX_JSON_PREVIEW_CHARS = 12_000;

export interface ParsedSkillEntry {
  name: string;
  title?: string;
  whenToUse?: string;
  content: string;
  references?: string[];
}

export interface ParsedSkillReference {
  skill: string;
  reference: string;
  content: string;
}

export interface ParsedSkillsReadOutput {
  requested: string[];
  skills: ParsedSkillEntry[];
  references: ParsedSkillReference[];
  alreadyLoaded: string[];
  missing: string[];
}

export function extractToolArgs(request: unknown): unknown {
  if (!request || typeof request !== "object") return request;
  const raw = request as Record<string, unknown>;
  if ("args" in raw && raw.args !== undefined) return raw.args;
  return request;
}

export function extractSkillNamesFromRequest(request: unknown): string[] {
  const args = extractToolArgs(request);
  if (!args || typeof args !== "object") return [];
  const names = (args as Record<string, unknown>).names;
  if (!Array.isArray(names)) return [];
  return names.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function parseSkillsReadNode(node: ExecutionNodeView): ParsedSkillsReadOutput | null {
  if (node.name !== "skills_read") return null;
  const requested = extractSkillNamesFromRequest(node.request);
  const out =
    node.output && typeof node.output === "object"
      ? (node.output as Record<string, unknown>)
      : null;
  const skills: ParsedSkillEntry[] = Array.isArray(out?.skills)
    ? out.skills
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((item) => ({
          name: typeof item.name === "string" ? item.name : "",
          ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
          ...(typeof item.whenToUse === "string" && item.whenToUse
            ? { whenToUse: item.whenToUse }
            : {}),
          content: typeof item.content === "string" ? item.content : "",
          ...(Array.isArray(item.references)
            ? {
                references: item.references.filter(
                  (ref): ref is string => typeof ref === "string" && ref.trim().length > 0,
                ),
              }
            : {}),
        }))
        .filter((item) => Boolean(item.name))
    : [];
  const references: ParsedSkillReference[] = Array.isArray(out?.references)
    ? out.references
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object"),
        )
        .map((item) => ({
          skill: typeof item.skill === "string" ? item.skill : "",
          reference: typeof item.reference === "string" ? item.reference : "",
          content: typeof item.content === "string" ? item.content : "",
        }))
        .filter((item) => Boolean(item.skill && item.reference))
    : [];
  const alreadyLoaded: string[] = Array.isArray(out?.alreadyLoaded)
    ? out.alreadyLoaded.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const missing: string[] = Array.isArray(out?.missing)
    ? out.missing.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  return { requested, skills, references, alreadyLoaded, missing };
}

export function summarizeToolRequest(request: unknown): string {
  const args = extractToolArgs(request);
  if (typeof args === "string") return args.length > 72 ? `${args.slice(0, 72)}…` : args;
  if (!args || typeof args !== "object") return "";
  const record = args as Record<string, unknown>;
  if (Array.isArray(record.names)) {
    const names = record.names.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
    if (names.length) {
      const joined = names.join("、");
      return joined.length > 72 ? `${joined.slice(0, 72)}…` : joined;
    }
  }
  if (typeof record.owner === "string" && typeof record.repo === "string") {
    const path = typeof record.path === "string" && record.path ? `:${record.path}` : "";
    return `${record.owner}/${record.repo}${path}`;
  }
  if (typeof record.command === "string" && record.command.trim()) {
    const cwd = typeof record.cwd === "string" && record.cwd ? `[${record.cwd}] ` : "";
    const text = `${cwd}${record.command.trim()}`;
    return text.length > 72 ? `${text.slice(0, 72)}…` : text;
  }
  if (typeof record.cwd === "string" && typeof record.action === "string") {
    const q = typeof record.query === "string" && record.query ? ` · ${record.query}` : "";
    return `${record.cwd} · ${record.action}${q}`;
  }
  for (const key of [
    "url",
    "query",
    "pattern",
    "artifactId",
    "cwd",
    "owner",
    "slot",
    "category",
    "input",
    "task",
    "template",
    "path",
    "expression",
  ]) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return val.length > 64 ? `${val.slice(0, 64)}…` : val;
    }
  }
  const first = Object.entries(record).find(
    ([, val]) => typeof val === "string" || typeof val === "number",
  );
  if (!first) return "";
  const str = String(first[1]);
  return `${first[0]}=${str.length > 48 ? `${str.slice(0, 48)}…` : str}`;
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    return value.length > MAX_JSON_PREVIEW_CHARS
      ? `${value.slice(0, MAX_JSON_PREVIEW_CHARS)}\n…(已截断，完整内容请查看右侧请求详情)`
      : value;
  }
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return "";
    return text.length > MAX_JSON_PREVIEW_CHARS
      ? `${text.slice(0, MAX_JSON_PREVIEW_CHARS)}\n…(已截断，完整内容请查看右侧请求详情)`
      : text;
  } catch {
    return String(value);
  }
}

export function estimatePayloadTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    return 0;
  }
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.max(1, Math.round(cjk * 0.72 + other / 3.6));
}

export function formatTokenDelta(tokens: number): string {
  if (tokens <= 0) return "+0 tok";
  if (tokens < 1000) return `+${tokens} tok`;
  return `+${(tokens / 1000).toFixed(1)}k tok`;
}

export function tokenSeverity(tokens: number): "low" | "mid" | "high" {
  if (tokens >= 2500) return "high";
  if (tokens >= 600) return "mid";
  return "low";
}

function formatPayloadSize(value: unknown): string {
  if (value === undefined) return "";
  try {
    const bytes = new TextEncoder().encode(
      typeof value === "string" ? value : JSON.stringify(value),
    ).length;
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  } catch {
    return "";
  }
}

export function classifyToolPayloadMode(node: ExecutionNodeView): {
  mode: "offloaded" | "compacted" | "inline";
  badge: string;
  artifactId?: string;
} {
  const modelOut = node.modelOutput;
  if (modelOut === undefined) {
    return { mode: "inline", badge: "直传 LLM" };
  }
  const rec =
    modelOut && typeof modelOut === "object" && !Array.isArray(modelOut)
      ? (modelOut as Record<string, unknown>)
      : null;
  const nested =
    rec?.result && typeof rec.result === "object" && !Array.isArray(rec.result)
      ? (rec.result as Record<string, unknown>)
      : null;
  const offloadedObj = rec?.offloaded === true ? rec : nested?.offloaded === true ? nested : null;
  if (offloadedObj) {
    const artifactId =
      typeof offloadedObj.artifactId === "string" ? offloadedObj.artifactId : undefined;
    return {
      mode: "offloaded",
      badge: artifactId ? `已落盘 ${artifactId}` : "已落盘",
      ...(artifactId ? { artifactId } : {}),
    };
  }
  if (rec?.refs && typeof rec.refs === "object") {
    return { mode: "compacted", badge: "已压缩 refs" };
  }
  return { mode: "compacted", badge: "已归档/精简" };
}

export function ToolCallTraceItem({
  node,
  elapsedMs,
  showStateLabel = false,
}: {
  node: ExecutionNodeView;
  elapsedMs?: number | undefined;
  showStateLabel?: boolean;
}) {
  const parsedSkills = parseSkillsReadNode(node);
  const argSummary = summarizeToolRequest(node.request);
  const argsValue = extractToolArgs(node.request);
  const argsJson = formatJsonPreview(argsValue);
  const outputJson = node.error ? node.error : formatJsonPreview(node.output);
  const hasSeparateModelOutput = !node.error && node.modelOutput !== undefined;
  const modelOutputJson = hasSeparateModelOutput ? formatJsonPreview(node.modelOutput) : "";
  const delivery = !node.error && node.state === "done" ? classifyToolPayloadMode(node) : null;
  const modelSize = hasSeparateModelOutput ? formatPayloadSize(node.modelOutput) : "";
  const rawSize = !node.error && node.output !== undefined ? formatPayloadSize(node.output) : "";
  const llmTokens =
    !node.error && node.state === "done"
      ? estimatePayloadTokens(hasSeparateModelOutput ? node.modelOutput : node.output)
      : 0;
  const duration = elapsedMs ?? node.durationMs;
  const stateLabel =
    node.state === "running" ? "执行中" : node.state === "failed" ? "失败" : "已完成";

  if (parsedSkills) {
    const pills = [
      ...parsedSkills.skills.map((s) => ({
        key: `s:${s.name}`,
        label: s.title ? `${s.name} · ${s.title}` : s.name,
        kind: "skill" as const,
      })),
      ...parsedSkills.references.map((r) => ({
        key: `r:${r.skill}/${r.reference}`,
        label: `${r.skill}/${r.reference}`,
        kind: "ref" as const,
      })),
      ...parsedSkills.alreadyLoaded.map((a) => ({
        key: `a:${a}`,
        label: `${a}（已沿用）`,
        kind: "ref" as const,
      })),
      ...parsedSkills.missing.map((m) => ({
        key: `m:${m}`,
        label: `${m}（未命中）`,
        kind: "missing" as const,
      })),
    ];
    const fallbackRequested =
      pills.length === 0
        ? parsedSkills.requested.map((name) => ({
            key: `req:${name}`,
            label: name,
            kind: name.includes("/") ? ("ref" as const) : ("skill" as const),
          }))
        : pills;

    return (
      <li className="live-trace-item live-trace-item--skill">
        <details className="live-trace-details">
          <summary className="live-trace-row live-trace-row--expandable live-trace-row--skill">
            <ChevronRight
              size={11}
              strokeWidth={2}
              className="live-trace-chevron"
              aria-hidden="true"
            />
            <span className="skill-read-badge">
              <BookOpen size={11} strokeWidth={1.75} aria-hidden="true" />
              <span>阅读 Skill</span>
            </span>
            <span className="skill-read-pills">
              {fallbackRequested.map((pill) => (
                <span key={pill.key} className={`skill-read-pill skill-read-pill--${pill.kind}`}>
                  {pill.kind === "ref" && (
                    <FileText size={10} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>{pill.label}</span>
                </span>
              ))}
            </span>
            <span className="caption numeric live-trace-meta">
              {showStateLabel
                ? `${stateLabel}${duration != null ? ` · ${formatDuration(duration)}` : ""}`
                : node.state === "failed"
                  ? "失败"
                  : duration != null
                    ? formatDuration(duration)
                    : ""}
            </span>
          </summary>
          <div className="live-trace-payload skill-read-payload">
            {node.error && (
              <pre className="live-trace-json live-trace-json--error">{node.error}</pre>
            )}
            {parsedSkills.skills.map((skill) => (
              <div key={skill.name} className="skill-read-card">
                <div className="skill-read-card-head">
                  <span className="skill-read-card-title">
                    <BookOpen size={12} strokeWidth={1.75} aria-hidden="true" />
                    <strong>{skill.title ?? skill.name}</strong>
                    <code>{skill.name}</code>
                  </span>
                  {skill.references && skill.references.length > 0 && (
                    <span className="caption numeric">含 {skill.references.length} 份参考手册</span>
                  )}
                </div>
                {skill.content && <pre className="skill-read-content">{skill.content}</pre>}
              </div>
            ))}
            {parsedSkills.references.map((ref) => (
              <div key={`${ref.skill}/${ref.reference}`} className="skill-read-card">
                <div className="skill-read-card-head">
                  <span className="skill-read-card-title">
                    <FileText size={12} strokeWidth={1.75} aria-hidden="true" />
                    <strong>{ref.reference}</strong>
                    <code>
                      {ref.skill}/{ref.reference}
                    </code>
                  </span>
                  <span className="caption">参考手册</span>
                </div>
                {ref.content && <pre className="skill-read-content">{ref.content}</pre>}
              </div>
            ))}
            {parsedSkills.alreadyLoaded.length > 0 && (
              <p className="caption">
                本轮已加载并自动去重跳过：{parsedSkills.alreadyLoaded.join("、")}
              </p>
            )}
            {parsedSkills.missing.length > 0 && (
              <p className="caption skill-read-missing">
                未找到或不在当前作用域：{parsedSkills.missing.join("、")}
              </p>
            )}
            {!node.error &&
              parsedSkills.skills.length === 0 &&
              parsedSkills.references.length === 0 &&
              parsedSkills.alreadyLoaded.length === 0 &&
              parsedSkills.missing.length === 0 && (
                <p className="caption">
                  {node.state === "running" ? "正在读取 Skill…" : "无返回内容"}
                </p>
              )}
          </div>
        </details>
      </li>
    );
  }

  return (
    <li className="live-trace-item">
      <details className="live-trace-details">
        <summary className="live-trace-row live-trace-row--expandable">
          <ChevronRight
            size={11}
            strokeWidth={2}
            className="live-trace-chevron"
            aria-hidden="true"
          />
          <code>{node.name}</code>
          {argSummary && <span className="live-trace-arg">{argSummary}</span>}
          {delivery && delivery.mode !== "inline" && (
            <span
              className="cli-mode-badge"
              title={
                rawSize && modelSize ? `真实落盘 ${rawSize} → LLM 实际读取 ${modelSize}` : undefined
              }
            >
              {delivery.badge}
            </span>
          )}
          {llmTokens > 0 && (
            <span className={`tok-pill tok-pill--${tokenSeverity(llmTokens)} numeric`}>
              {formatTokenDelta(llmTokens)}
            </span>
          )}
          <span className="caption numeric live-trace-meta">
            {showStateLabel
              ? `${stateLabel}${duration != null ? ` · ${formatDuration(duration)}` : ""}`
              : node.state === "failed"
                ? "失败"
                : duration != null
                  ? formatDuration(duration)
                  : ""}
          </span>
        </summary>
        <div className="live-trace-payload">
          {argsJson && argsJson !== "{}" && (
            <div className="live-trace-block">
              <span className="caption live-trace-block-label">入参 JSON</span>
              <pre className="live-trace-json">{argsJson}</pre>
            </div>
          )}
          {hasSeparateModelOutput ? (
            <>
              <div className="live-trace-block">
                <span className="caption live-trace-block-label">
                  LLM 实际读到的 JSON（{delivery?.badge ?? "精简后"}
                  {modelSize ? ` · ${modelSize}` : ""}）
                </span>
                <pre className="live-trace-json">{modelOutputJson}</pre>
              </div>
              {outputJson && (
                <details className="live-trace-block">
                  <summary className="caption live-trace-block-label">
                    真实落盘 / 原始输出 JSON（未直接进上下文{rawSize ? ` · ${rawSize}` : ""}）
                  </summary>
                  <pre className="live-trace-json">{outputJson}</pre>
                </details>
              )}
            </>
          ) : (
            <div className="live-trace-block">
              <span className="caption live-trace-block-label">
                {node.error
                  ? "错误"
                  : node.state === "running"
                    ? "输出（等待返回…）"
                    : `输出 JSON（直传 LLM${rawSize ? ` · ${rawSize}` : ""}）`}
              </span>
              {outputJson ? (
                <pre
                  className={
                    node.error ? "live-trace-json live-trace-json--error" : "live-trace-json"
                  }
                >
                  {outputJson}
                </pre>
              ) : (
                <p className="caption">{node.state === "running" ? "工具执行中…" : "无输出内容"}</p>
              )}
            </div>
          )}
        </div>
      </details>
    </li>
  );
}
