import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { MediaSegment } from "@agent-platform/protocol";
import type { ModelAttachment } from "@agent-platform/models";
import type { ArchivedMessage } from "@agent-platform/store";

const MAX_IMAGES = 4;
const MAX_DOCS = 2;
const MAX_BINARY_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_CHARS = 16_000;

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".csv",
  ".tsv",
  ".log",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".cs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".sh",
  ".ps1",
  ".sql",
  ".ini",
  ".conf",
  ".env",
]);

function isTextFile(seg: MediaSegment): boolean {
  const mime = (seg.mimeType ?? "").toLowerCase();
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/yaml"
  ) {
    return true;
  }
  const ext = extname(seg.fileName ?? seg.localPath ?? "").toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function isPdfFile(seg: MediaSegment): boolean {
  const mime = (seg.mimeType ?? "").toLowerCase();
  if (mime === "application/pdf") return true;
  return extname(seg.fileName ?? seg.localPath ?? "").toLowerCase() === ".pdf";
}

function guessImageMime(seg: MediaSegment): string {
  if (seg.mimeType?.startsWith("image/")) return seg.mimeType;
  const ext = extname(seg.fileName ?? seg.localPath ?? "").toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  return "image/png";
}

async function readMediaBytes(
  seg: MediaSegment,
  connectorToken: string | undefined,
  signal: AbortSignal,
): Promise<Buffer | null> {
  if (seg.localPath) {
    try {
      const info = await stat(seg.localPath);
      if (info.isFile() && info.size > 0 && info.size <= MAX_BINARY_BYTES) {
        return await readFile(seg.localPath);
      }
    } catch {
      // Fall back to HTTP fetch if local path is unavailable on this host.
    }
  }
  const url = seg.url ?? seg.sourceUrl;
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const deadline = AbortSignal.timeout(15_000);
    const merged = AbortSignal.any([signal, deadline]);
    const headers: Record<string, string> = {};
    if (connectorToken && seg.url && url === seg.url) {
      headers.authorization = `Bearer ${connectorToken}`;
    }
    const res = await fetch(url, { headers, signal: merged });
    if (!res.ok) return null;
    const len = Number(res.headers.get("content-length") ?? "0");
    if (len > MAX_BINARY_BYTES) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0 || buf.length > MAX_BINARY_BYTES) return null;
    return buf;
  } catch {
    return null;
  }
}

export interface LoadedConversationMedia {
  attachments: ModelAttachment[];
  textBlocks: string[];
  summary: string | null;
}

export async function loadConversationMedia(
  current: ArchivedMessage,
  quoted: ArchivedMessage[],
  recent: ArchivedMessage[],
  signal: AbortSignal,
  connectorToken?: string,
): Promise<LoadedConversationMedia> {
  // Prioritize current message -> quoted messages -> recent 5 messages with media
  const seenMsg = new Set<string>();
  const orderedMessages: { msg: ArchivedMessage; sourceLabel: string }[] = [];
  const push = (msg: ArchivedMessage, sourceLabel: string) => {
    if (seenMsg.has(msg.id)) return;
    seenMsg.add(msg.id);
    orderedMessages.push({ msg, sourceLabel });
  };
  push(current, "当前消息");
  for (const q of quoted) push(q, "引用消息");
  const recentTail = recent
    .filter((item) => item.id !== current.id && !item.self)
    .slice(-5)
    .reverse();
  for (const item of recentTail) {
    if (item.message.segments.some((s) => s.type === "media")) {
      push(item, `${item.message.sender.nickname ?? item.message.sender.userId} 刚才发送`);
    }
  }

  const attachments: ModelAttachment[] = [];
  const textBlocks: string[] = [];
  const seenKeys = new Set<string>();
  let imageCount = 0;
  let pdfCount = 0;
  let textCount = 0;

  for (const { msg, sourceLabel } of orderedMessages) {
    for (const seg of msg.message.segments) {
      if (seg.type !== "media") continue;
      const dedupeKey = seg.mediaId ?? seg.localPath ?? seg.url ?? seg.sourceUrl;
      if (dedupeKey && seenKeys.has(dedupeKey)) continue;
      if (dedupeKey) seenKeys.add(dedupeKey);

      if (seg.kind === "image" || seg.mimeType?.startsWith("image/")) {
        if (imageCount >= MAX_IMAGES) continue;
        const buf = await readMediaBytes(seg, connectorToken, signal);
        if (!buf) continue;
        attachments.push({
          kind: "image",
          mimeType: guessImageMime(seg),
          dataBase64: buf.toString("base64"),
          ...(seg.fileName ? { fileName: seg.fileName } : {}),
        });
        imageCount++;
      } else if (isPdfFile(seg)) {
        if (pdfCount + textCount >= MAX_DOCS) continue;
        const buf = await readMediaBytes(seg, connectorToken, signal);
        if (!buf) continue;
        attachments.push({
          kind: "file",
          mimeType: "application/pdf",
          dataBase64: buf.toString("base64"),
          fileName: seg.fileName ?? "document.pdf",
        });
        pdfCount++;
      } else if (isTextFile(seg)) {
        if (pdfCount + textCount >= MAX_DOCS) continue;
        const buf = await readMediaBytes(seg, connectorToken, signal);
        if (!buf || buf.subarray(0, 4096).includes(0)) continue;
        const decoded = buf.toString("utf8");
        const content =
          decoded.length > MAX_TEXT_CHARS
            ? `${decoded.slice(0, MAX_TEXT_CHARS)}\n...(truncated)`
            : decoded;
        textBlocks.push(
          `[文件附件（${sourceLabel}）：${seg.fileName ?? "text.txt"}]\n\`\`\`\n${content}\n\`\`\``,
        );
        textCount++;
      }
    }
  }

  const parts: string[] = [];
  if (imageCount) parts.push(`${imageCount} 张图片`);
  if (pdfCount) parts.push(`${pdfCount} 份 PDF`);
  if (textCount) parts.push(`${textCount} 份文本文件`);
  return {
    attachments,
    textBlocks,
    summary: parts.length ? `已加载多模态附件：${parts.join("、")}` : null,
  };
}
