import { summarizeJsonSchema, truncateText } from "./json-summary.js";
import { extractMatchWindow } from "./jsonl.js";
import type { OffloadedToolPayload } from "./store.js";
import {
  detectSourceListField,
  findWebFocus,
  isDocumentPayload,
  webEvidence,
} from "./web-evidence.js";

const MAX_SCHEMA_CHARS = 2_000;

/**
 * Builds a shape-driven offload envelope (compact schema + optional document focus preview
 * or source list excerpts) with zero tool-name hardcoding.
 */
export function buildOffloadEnvelope(params: {
  artifactId: string;
  tool: string;
  bytes: number;
  lines: number;
  truncatedOnDisk: boolean;
  storedValue: unknown;
  focus?: string | undefined;
}): OffloadedToolPayload {
  const { artifactId, tool, bytes, lines, truncatedOnDisk, storedValue, focus } = params;
  const web =
    storedValue && typeof storedValue === "object"
      ? (storedValue as Record<string, unknown>)
      : undefined;
  const singleDoc = isDocumentPayload(web);
  const nestedDoc = !singleDoc && isDocumentPayload(web?.data) ? web.data : undefined;
  const rawTextBody =
    !singleDoc && !nestedDoc && typeof web?.text === "string" && web.text.length >= 500
      ? web.text
      : undefined;
  const detectedSourcePath = singleDoc || nestedDoc ? undefined : detectSourceListField(web);
  const hasSingleMetadataSourceOnly =
    Boolean(rawTextBody) &&
    Boolean(detectedSourcePath) &&
    Array.isArray(web?.[detectedSourcePath!]) &&
    (web?.[detectedSourcePath!] as unknown[]).length <= 1;
  const sourcePath = hasSingleMetadataSourceOnly ? undefined : detectedSourcePath;
  const content = singleDoc
    ? web.content
    : nestedDoc
      ? nestedDoc.content
      : hasSingleMetadataSourceOnly || (!sourcePath && rawTextBody)
        ? rawTextBody
        : undefined;
  const contentJsonPath = singleDoc ? "content" : nestedDoc ? "data.content" : "text";
  const isItemList = sourcePath === "items";
  const match = content && focus ? findWebFocus(content, focus) : undefined;
  const previewSource = nestedDoc ?? storedValue;
  const preview = webEvidence(tool, previewSource)
    .slice(0, isItemList ? 6 : sourcePath ? 3 : singleDoc || nestedDoc ? 1 : 5)
    .map(({ evidence, index }) => {
      if (sourcePath) {
        return {
          ...evidence,
          excerpt: truncateText(evidence.excerpt, isItemList ? 150 : 300),
          sourcePath: `${sourcePath}[${index}]`,
        };
      }
      if (!content || !match) return evidence;
      const start = match.index ? content.lastIndexOf("\n", match.index - 1) + 1 : 0;
      const next = content.indexOf("\n", match.index);
      const line = content.slice(start, next < 0 ? undefined : next).trimEnd();
      return {
        ...evidence,
        excerpt: extractMatchWindow(line, match.index - start, match.length, 550),
        line: match.line,
        ...(match.tableHeader ? { tableHeader: truncateText(match.tableHeader, 220) } : {}),
      };
    });
  const readContent =
    content !== undefined
      ? {
          artifactId,
          jsonPath: contentJsonPath,
          ...(match ? { startLine: Math.max(1, match.line - 1), endLine: match.line + 1 } : {}),
        }
      : undefined;
  const docLinks = singleDoc ? web?.links : nestedDoc ? nestedDoc.links : undefined;
  const docQuery = singleDoc ? web?.docsQuery : nestedDoc ? nestedDoc.docsQuery : undefined;
  const docTruncated = singleDoc ? web?.truncated : nestedDoc ? nestedDoc.truncated : undefined;
  const sourceList =
    sourcePath && Array.isArray(web?.[sourcePath]) ? (web?.[sourcePath] as unknown[]) : undefined;
  const firstSourceItem = sourceList?.[0];
  const sourceItemKeys =
    firstSourceItem && typeof firstSourceItem === "object" && !Array.isArray(firstSourceItem)
      ? Object.keys(firstSourceItem as Record<string, unknown>).slice(0, 10)
      : undefined;
  const schema =
    readContent && singleDoc
      ? { content: "string", ...(Array.isArray(docLinks) ? { links: "array" } : {}) }
      : sourcePath
        ? {
            [sourcePath]: {
              length: sourceList?.length ?? 0,
              ...(sourceItemKeys?.length ? { itemKeys: sourceItemKeys } : {}),
            },
            ...(typeof web?.text === "string" ? { text: `string(${web.text.length} chars)` } : {}),
            ...(web?.data !== undefined ? { data: summarizeJsonSchema(web.data) } : {}),
          }
        : summarizeJsonSchema(storedValue);
  const schemaJson = JSON.stringify(schema);
  return {
    offloaded: true,
    artifactId,
    tool,
    bytes,
    lines,
    ...(truncatedOnDisk ? { truncatedOnDisk: true } : {}),
    schema:
      schemaJson.length <= MAX_SCHEMA_CHARS ? schema : truncateText(schemaJson, MAX_SCHEMA_CHARS),
    ...(preview.length ? { preview } : {}),
    ...(docQuery && Array.isArray(docLinks) ? { links: docLinks.slice(0, 8) } : {}),
    ...(readContent ? { readContent } : {}),
    ...(readContent && focus ? { focusMatch: match?.match ?? "none" } : {}),
    ...(readContent && docTruncated === true ? { contentTruncated: true } : {}),
    hint: isItemList
      ? "列表摘要已落盘；按 items[下标] 分段回读缺项，jsonPath 不加 result 前缀。"
      : readContent
        ? `preview 是正文摘录，links 仅作导航。优先按 readContent（jsonPath="${contentJsonPath}"）回读正文，或用 artifact_grep(artifactId, jsonPath="${contentJsonPath}", pattern=精确标识符) 定位。`
        : sourcePath
          ? `预览用于筛选来源；按 schema 所示真实路径分段读取（${sourcePath}[*] 仅含 itemKeys 字段，完整正文/数据在顶层 text 或 data 中），不要猜测未声明字段。`
          : "结果已按 JSONL 落盘；预览不足时用 artifact_read(artifactId, jsonPath/startLine/endLine) 分段读取，不知位置才用 artifact_grep(artifactId, pattern)。jsonPath 从工具字段开始。",
  };
}
