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

const KNOWN_BINARY_EXTENSIONS = new Set([
  ".zip",
  ".7z",
  ".rar",
  ".tar",
  ".gz",
  ".bz2",
  ".xz",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".mp3",
  ".wav",
  ".ogg",
  ".amr",
  ".silk",
  ".mp4",
  ".mov",
  ".avi",
  ".mkv",
  ".webm",
  ".pdf",
]);

function isTextFile(seg: MediaSegment): boolean {
  const mime = (seg.mimeType ?? "").toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml" ||
    mime === "application/markdown"
  ) {
    return true;
  }
  const ext = extname(seg.fileName ?? seg.localPath ?? "").toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

function mightBeGenericTextFile(seg: MediaSegment): boolean {
  if (seg.kind !== "file") return false;
  const ext = extname(seg.fileName ?? seg.localPath ?? "").toLowerCase();
  if (ext && KNOWN_BINARY_EXTENSIONS.has(ext)) return false;
  const mime = (seg.mimeType ?? "").toLowerCase().split(";", 1)[0]?.trim() ?? "";
  return !mime || mime === "application/octet-stream";
}

function decodeTextBuffer(buf: Buffer): string | null {
  if (buf.length === 0) return "";
  // UTF-16 LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  // UTF-16 BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString("utf16le");
  }
  // Reject binary payloads containing NUL bytes
  const sample = buf.subarray(0, 4096);
  if (sample.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    // Fall back to GB18030 for legacy Chinese Windows text/markdown files
    try {
      text = new TextDecoder("gb18030").decode(buf);
    } catch {
      text = buf.toString("utf8");
    }
  }
  // Reject binary-looking buffers with too many non-whitespace control characters
  let controlCount = 0;
  const checkLen = Math.min(text.length, 4096);
  for (let i = 0; i < checkLen; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      controlCount++;
    }
  }
  if (checkLen > 0 && controlCount / checkLen > 0.05) return null;
  return text.replace(/^\uFEFF/, "");
}

function wrapInSafeFence(content: string): string {
  const matches = content.match(/`{3,}/g);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${content}\n${fence}`;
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
  connectorToken: ((url: string) => string | undefined) | undefined,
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
    const token = seg.url ? connectorToken?.(url) : undefined;
    if (token) headers.authorization = `Bearer ${token}`;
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

const RECENT_MEDIA_WINDOW_MS = 2 * 60 * 1000;
const MEDIA_REFERENCE_RE =
  /(?:图|截图|照片|相片|画面|壁纸|表情|视频|封面|文件|文档|附件|日志|报错|代码图|pdf|txt|md|markdown|readme|笔记|总结|整理|翻译|上面|这张|那张|这图|那图|这份|这个文件|看看这个|看下这个|读一下|读下|帮我读|啥情况|什么情况|什么歌|这是啥|这是什么|发了啥|发了什么|帮我看|帮我认|ocr|识图)/i;

const MEDIA_CREATE_RE =
  /(?:画|绘制|生成|创作|做一张|画一张|画一下|来一张|写一个).{0,12}(?:图|画|照片|svg|壁纸|头像|海报)/i;
const MEDIA_DEICTIC_RE =
  /(?:这张|那张|这图|那图|上图|上面|刚才|刚刚|发的那|帮我看|帮我认|ocr|识图|看看这个|看下这个)/i;

function shouldFallbackRecentMedia(current: ArchivedMessage): boolean {
  const text = current.message.segments
    .flatMap((seg) => (seg.type === "text" ? [seg.text] : []))
    .join(" ")
    .trim();
  if (!text) return true;
  if (MEDIA_CREATE_RE.test(text) && !MEDIA_DEICTIC_RE.test(text)) return false;
  return MEDIA_REFERENCE_RE.test(text);
}

export async function loadConversationMedia(
  current: ArchivedMessage,
  quoted: ArchivedMessage[],
  recent: ArchivedMessage[],
  signal: AbortSignal,
  mediaToken?: (connectorId: string, url: string) => string | undefined,
): Promise<LoadedConversationMedia> {
  // Always load media from current message and explicitly quoted messages.
  // Only fall back to recent group media when the current turn has no direct/quoted
  // media AND explicitly references an image/file (preferring the same speaker within 2 min),
  // preventing unrelated group images from leaking into casual text replies.
  const seenMsg = new Set<string>();
  const orderedMessages: { msg: ArchivedMessage; sourceLabel: string }[] = [];
  const push = (msg: ArchivedMessage, sourceLabel: string) => {
    if (seenMsg.has(msg.id)) return;
    seenMsg.add(msg.id);
    orderedMessages.push({ msg, sourceLabel });
  };
  push(current, "当前消息");
  for (const q of quoted) {
    const qSpeaker = q.message.sender.nickname ?? q.message.sender.userId;
    push(q, `引用消息（${qSpeaker}）`);
  }

  const hasDirectOrQuotedMedia = orderedMessages.some(({ msg }) =>
    msg.message.segments.some((s) => s.type === "media"),
  );
  if (!hasDirectOrQuotedMedia && shouldFallbackRecentMedia(current)) {
    const currentMs = Date.parse(current.message.sentAt);
    const recentWithMedia = recent
      .filter((item) => {
        if (item.id === current.id || item.self) return false;
        if (!item.message.segments.some((s) => s.type === "media")) return false;
        const itemMs = Date.parse(item.message.sentAt);
        if (Number.isFinite(currentMs) && Number.isFinite(itemMs)) {
          return currentMs - itemMs <= RECENT_MEDIA_WINDOW_MS && currentMs - itemMs >= 0;
        }
        return true;
      })
      .slice(-5)
      .reverse();

    const sameSpeaker = recentWithMedia.find(
      (item) => item.message.sender.userId === current.message.sender.userId,
    );
    const chosen = sameSpeaker ?? recentWithMedia[0];
    if (chosen) {
      const speaker = chosen.message.sender.nickname ?? chosen.message.sender.userId;
      push(chosen, `${speaker} 刚才发送`);
    }
  }

  const attachments: ModelAttachment[] = [];
  const textBlocks: string[] = [];
  const seenKeys = new Set<string>();
  let imageCount = 0;
  let pdfCount = 0;
  let textCount = 0;
  const imageNotes: string[] = [];

  for (const { msg, sourceLabel } of orderedMessages) {
    const token = (url: string) => mediaToken?.(msg.connectorId, url);
    for (const seg of msg.message.segments) {
      if (seg.type !== "media") continue;
      const dedupeKey = seg.mediaId ?? seg.localPath ?? seg.url ?? seg.sourceUrl;
      if (dedupeKey && seenKeys.has(dedupeKey)) continue;
      if (dedupeKey) seenKeys.add(dedupeKey);

      if (seg.kind === "image" || seg.mimeType?.startsWith("image/")) {
        if (imageCount >= MAX_IMAGES) continue;
        const buf = await readMediaBytes(seg, token, signal);
        if (!buf) continue;
        attachments.push({
          kind: "image",
          mimeType: guessImageMime(seg),
          dataBase64: buf.toString("base64"),
          ...(seg.fileName ? { fileName: seg.fileName } : {}),
        });
        imageCount++;
        imageNotes.push(`图${imageCount}（来自${sourceLabel}）`);
      } else if (isPdfFile(seg)) {
        if (pdfCount + textCount >= MAX_DOCS) continue;
        const buf = await readMediaBytes(seg, token, signal);
        if (!buf) continue;
        attachments.push({
          kind: "file",
          mimeType: "application/pdf",
          dataBase64: buf.toString("base64"),
          fileName: seg.fileName ?? "document.pdf",
        });
        pdfCount++;
      } else if (isTextFile(seg) || mightBeGenericTextFile(seg)) {
        if (pdfCount + textCount >= MAX_DOCS) continue;
        const buf = await readMediaBytes(seg, token, signal);
        if (!buf) continue;
        const decoded = decodeTextBuffer(buf);
        if (decoded === null) continue;
        const content =
          decoded.length > MAX_TEXT_CHARS
            ? `${decoded.slice(0, MAX_TEXT_CHARS)}\n...(truncated)`
            : decoded;
        textBlocks.push(
          `[文件附件（${sourceLabel}）：${seg.fileName ?? "text.txt"}]\n${wrapInSafeFence(content)}`,
        );
        textCount++;
      }
    }
  }

  if (imageNotes.length > 0) {
    textBlocks.unshift(`[附带图片说明：${imageNotes.join("、")}]`);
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
