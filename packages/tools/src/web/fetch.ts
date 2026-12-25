import { execFile } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { RawToolArtifact } from "../artifacts/store.js";
import { findWebFocus } from "../artifacts/web-evidence.js";
import { docsLinks } from "../artifacts/docs-links.js";
import {
  extractHtmlContent,
  extractReadableHtmlContent,
  sanitizeMarkdownContent,
} from "../artifacts/content-sanitizer.js";

export { extractHtmlContent, extractReadableHtmlContent };

const execFileAsync = promisify(execFile);

export const webFetchName = "web_fetch";
export const webFetchDescription =
  "读取公开网页正文与表格。找官方文档子页用 docsQuery，核实正文细节用 focus。原始内容按需用 rawArtifactId 和 artifact_grep/artifact_read 查 rawData。";

export const webFetchInput = z.strictObject({
  url: z
    .string()
    .trim()
    .url("必须是合法的 http/https URL")
    .max(2048)
    .describe("要抓取的公开网页 URL，例如 https://example.com/docs"),
  mode: z
    .enum(["auto", "http", "browser"])
    .optional()
    .describe(
      "抓取模式：auto（默认，先 HTTP 必要时自动回退无头浏览器）、http（仅静态抓取）、browser（强制无头浏览器渲染）",
    ),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(30_000)
    .optional()
    .describe("返回正文最大字符数，默认 6500"),
  includeLinks: z.boolean().optional().describe("是否提取页面内链接（最多 25 条），默认 false"),
  docsQuery: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe(
      "用简短主题或路径词检索当前页面、llms.txt 或 sitemap.xml 的同源链接，覆盖 includeLinks，最多 8 条。需另读目标正文。",
    ),
  focus: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .optional()
    .describe("可选：传原文里的精确标识符、字段名或短语，返回对应正文附近；未定位时返回开头并注明"),
});

type WebFetchInput = z.infer<typeof webFetchInput>;

function excerpt(text: string, { focus, maxChars = focus ? 4_500 : 6_500 }: WebFetchInput) {
  const match = focus ? findWebFocus(text, focus) : undefined;
  const index = match?.index ?? -1;
  const start = Math.min(
    Math.max(0, index - Math.floor(maxChars / 5)),
    Math.max(0, text.length - maxChars),
  );
  // A focused metric far down a table needs its column labels, even when the
  // original header is outside the excerpt. Keep only complete contiguous rows.
  if (match && start > 0) {
    const rowStart = text.lastIndexOf("\n", index) + 1;
    const rowEnd = text.indexOf("\n", index);
    const target = text.slice(rowStart, rowEnd < 0 ? undefined : rowEnd);
    const columns = (line: string) =>
      line
        .trim()
        .replace(/^\||\|$/g, "")
        .split(/(?<!\\)\|/);
    const width = columns(target).length;
    if (width > 1) {
      let cursor = rowStart;
      while (cursor > 0) {
        const previous = text.lastIndexOf("\n", cursor - 2) + 1;
        const line = text.slice(previous, cursor - 1);
        if (columns(line).length !== width) break;
        if (columns(line).every((c) => /^\s*:?-{2,}:?\s*$/.test(c))) {
          const headerStart = text.lastIndexOf("\n", previous - 2) + 1;
          const header = text.slice(headerStart, previous - 1);
          const prefix = text.slice(headerStart, cursor);
          if (
            previous > 0 &&
            headerStart < start &&
            columns(header).length === width &&
            prefix.length + target.length <= maxChars
          ) {
            const end = rowStart + maxChars - prefix.length;
            const tail = end >= text.length ? text.length : text.lastIndexOf("\n", end);
            return {
              focusMatched: true,
              truncated: true,
              content:
                "...(truncated)\n" +
                prefix +
                text.slice(rowStart, tail) +
                (tail < text.length ? "\n...(truncated)" : ""),
            };
          }
          break;
        }
        cursor = previous;
      }
    }
  }
  const end = start + maxChars;
  return {
    truncated: start > 0 || end < text.length,
    content: `${start > 0 ? "...(truncated)\n" : ""}${text.slice(start, end)}${end < text.length ? "\n...(truncated)" : ""}`,
    ...(focus ? { focusMatched: Boolean(match) } : {}),
  };
}

export const webFetchSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(webFetchInput, { io: "input" });
  return rest;
})();

export const imageInspectName = "image_inspect";
export const imageInspectDescription =
  "下载 1–3 张公开候选参考图并送入模型视觉上下文，用于与用户原图逐项比对特征（如识别二次元角色、游戏立绘、商品外观）。须先通过搜索找到直接图片 URL，单张上限 4MB，自带 SSRF 防护。";

export const imageInspectInput = z.strictObject({
  urls: z
    .array(z.string().trim().url("必须是合法的 http/https 图片 URL").max(2048))
    .min(1)
    .max(3)
    .describe("要拉取比对的候选图片直接 URL 列表（最多 3 张）"),
  purpose: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("本次视觉比对的目的简述（例如：核对候选角色立绘与用户原图）"),
});

export const imageInspectSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(imageInspectInput, { io: "input" });
  return rest;
})();

export interface WebFetchOptions {
  browserPath?: string;
  enableBrowserFallback?: boolean;
  timeoutMs?: number;
}

export interface WebFetchDeps {
  request?: typeof fetch;
  resolveDns?: (hostname: string) => Promise<string[]>;
  renderWithBrowser?: (
    url: string,
    options: { browserPath: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<string>;
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isBlockedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase();
  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip);
  if (kind === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // Unique local
    if (
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb")
    )
      return true; // Link-local
    if (ip.startsWith("::ffff:")) {
      const mapped = ip.slice("::ffff:".length);
      return isIP(mapped) === 4 ? isBlockedIpv4(mapped) : true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicUrl(
  rawUrl: string,
  resolveDns: (hostname: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true })).map((entry) => entry.address),
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("无效的 URL 格式");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅允许访问 http 或 https 协议的公开网页");
  }
  if (parsed.username || parsed.password) {
    throw new Error("不允许在 URL 中携带凭据");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("禁止访问本地或内网主机地址");
  }
  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) throw new Error("禁止访问私网、回环或保留 IP 地址");
    return parsed;
  }
  const addresses = await resolveDns(hostname);
  if (!addresses.length) throw new Error(`无法解析目标主机：${hostname}`);
  for (const addr of addresses) {
    if (isBlockedIp(addr)) throw new Error("目标域名解析到内网或保留 IP，已拒绝访问");
  }
  return parsed;
}

function detectCloakBrowserBinaries(): string[] {
  const root = join(homedir(), ".cloakbrowser");
  if (!existsSync(root)) return [];
  try {
    const dirs = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("chromium-"))
      .map((entry) => entry.name)
      .sort()
      .reverse();
    const binaries: string[] = [];
    for (const dir of dirs) {
      if (process.platform === "win32") {
        binaries.push(join(root, dir, "chrome.exe"));
      } else if (process.platform === "darwin") {
        binaries.push(
          join(root, dir, "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(root, dir, "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
          join(root, dir, "chrome"),
        );
      } else {
        binaries.push(join(root, dir, "chrome"), join(root, dir, "chromium"));
      }
    }
    return binaries;
  } catch {
    return [];
  }
}

export function detectHeadlessBrowser(customPath?: string): string | null {
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(customPath.trim());
  if (process.env.CLOAKBROWSER_PATH?.trim()) candidates.push(process.env.CLOAKBROWSER_PATH.trim());
  if (process.env.BROWSER_PATH?.trim()) candidates.push(process.env.BROWSER_PATH.trim());

  // Prefer locally installed CloakBrowser (~/.cloakbrowser/chromium-*) for stealth rendering
  candidates.push(...detectCloakBrowserBinaries());

  if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function buildRawArtifact(
  url: string,
  contentType: string,
  rawText: string,
  returnedContent: string,
  truncated: boolean,
  cleaned: boolean,
): RawToolArtifact | undefined {
  if (!rawText) return undefined;
  if (!truncated && !cleaned && rawText.length <= returnedContent.length + 256) return undefined;
  return {
    url,
    contentType,
    rawBytes: Buffer.byteLength(rawText, "utf8"),
    rawText,
  };
}

function looksLikeSpaShell(rawHtml: string, extractedText: string): boolean {
  if (extractedText.length >= 240) return false;
  const hasScript = /<script\b/i.test(rawHtml);
  const hasMountNode =
    /id=["'](?:root|app|__next|__nuxt|svelte)["']/i.test(rawHtml) ||
    /enable javascript|you need to enable javascript|loading\.\.\./i.test(rawHtml);
  return hasScript && (hasMountNode || extractedText.length < 80);
}

async function defaultRenderWithBrowser(
  url: string,
  options: { browserPath: string; timeoutMs: number; signal?: AbortSignal },
): Promise<string> {
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY;
  const profileDir = await mkdtemp(join(tmpdir(), "agent-platform-browser-"));
  const args = [
    "--headless",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-sync",
    "--mute-audio",
    ...(proxy ? [`--proxy-server=${proxy}`] : []),
    "--dump-dom",
    url,
  ];
  try {
    const { stdout } = await execFileAsync(options.browserPath, args, {
      timeout: options.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return stdout;
  } finally {
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export class WebFetchClient {
  private readonly request: typeof fetch;
  private readonly resolveDns: (hostname: string) => Promise<string[]>;
  private readonly renderWithBrowser: NonNullable<WebFetchDeps["renderWithBrowser"]>;

  constructor(deps: WebFetchDeps = {}) {
    this.request = deps.request ?? fetch;
    this.resolveDns =
      deps.resolveDns ??
      (async (host) => (await lookup(host, { all: true })).map((entry) => entry.address));
    this.renderWithBrowser = deps.renderWithBrowser ?? defaultRenderWithBrowser;
  }

  async fetchPage(rawInput: WebFetchInput, options: WebFetchOptions = {}, signal?: AbortSignal) {
    const input = webFetchInput.parse(rawInput);
    const mode = input.mode ?? "auto";
    const includeLinks = input.includeLinks ?? false;
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 5_000), 60_000);
    const allowBrowser = options.enableBrowserFallback !== false;

    const safeInitial = await assertSafePublicUrl(input.url, this.resolveDns);

    if (mode === "browser") {
      return this.fetchViaBrowser(safeInitial.href, input, options, timeoutMs, signal);
    }

    // Step 1: Fast HTTP fetch with per-hop SSRF validation
    let currentUrl = safeInitial;
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const deadline = AbortSignal.timeout(Math.min(timeoutMs, 15_000));
      const merged = signal ? AbortSignal.any([signal, deadline]) : deadline;
      const res = await this.request(currentUrl.href, {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          accept: input.docsQuery
            ? "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8"
            : "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        signal: merged,
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        if (!location) break;
        const nextUrl = new URL(location, currentUrl);
        currentUrl = await assertSafePublicUrl(nextUrl.href, this.resolveDns);
        continue;
      }
      response = res;
      break;
    }

    if (!response) throw new Error("重定向次数过多或目标响应异常");
    if (!response.ok) {
      // If anti-bot 403/429 on auto mode and browser is available, try headless browser
      if (mode === "auto" && allowBrowser && (response.status === 403 || response.status === 429)) {
        const browser = detectHeadlessBrowser(options.browserPath);
        if (browser) {
          return this.fetchViaBrowser(currentUrl.href, input, options, timeoutMs, signal);
        }
      }
      throw new Error(`目标网页返回 HTTP ${response.status}`);
    }

    const contentType = (response.headers.get("content-type") ?? "text/plain").toLowerCase();
    const rawBuffer = await readLimitedBytes(response, MAX_RESPONSE_BYTES);
    const rawText = rawBuffer.toString("utf8");

    if (!contentType.includes("html") && !contentType.includes("xhtml")) {
      const isMarkdown =
        contentType.includes("markdown") ||
        (contentType.includes("text/plain") &&
          /<(?:table|thead|tbody|style|script)\b/i.test(rawText));
      const cleanText = isMarkdown ? sanitizeMarkdownContent(rawText) : rawText;
      const sliced = excerpt(cleanText, input);
      const rawArtifact = buildRawArtifact(
        currentUrl.href,
        contentType,
        rawText,
        sliced.content,
        sliced.truncated,
        isMarkdown && cleanText !== rawText,
      );
      return {
        url: currentUrl.href,
        modeUsed: "http" as const,
        contentType,
        title: null,
        description: null,
        ...sliced,
        links: input.docsQuery ? docsLinks(rawText, currentUrl.href, input.docsQuery) : [],
        ...(input.docsQuery ? { docsQuery: input.docsQuery } : {}),
        ...(rawArtifact ? { __rawArtifact: rawArtifact } : {}),
      };
    }

    const extracted = await extractReadableHtmlContent(
      rawText,
      currentUrl.href,
      includeLinks,
      input.docsQuery,
    );
    if (mode === "auto" && allowBrowser && looksLikeSpaShell(rawText, extracted.text)) {
      const browser = detectHeadlessBrowser(options.browserPath);
      if (browser) {
        return this.fetchViaBrowser(currentUrl.href, input, options, timeoutMs, signal);
      }
    }

    const sliced = excerpt(extracted.text, input);
    const rawArtifact = buildRawArtifact(
      currentUrl.href,
      contentType,
      rawText,
      sliced.content,
      sliced.truncated,
      true,
    );
    return {
      url: currentUrl.href,
      modeUsed: "http" as const,
      contentType,
      title: extracted.title,
      description: extracted.description,
      ...(extracted.author ? { author: extracted.author } : {}),
      ...(extracted.published ? { published: extracted.published } : {}),
      ...sliced,
      links: extracted.links,
      ...(input.docsQuery ? { docsQuery: input.docsQuery } : {}),
      ...(rawArtifact ? { __rawArtifact: rawArtifact } : {}),
    };
  }

  private async fetchViaBrowser(
    url: string,
    input: WebFetchInput,
    options: WebFetchOptions,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    const browserPath = detectHeadlessBrowser(options.browserPath);
    if (!browserPath) {
      throw new Error(
        "未检测到本机 Chrome/Edge 无头浏览器，请在「工具与 MCP → 网页抓取」配置浏览器路径或改用 mode=http",
      );
    }
    const dom = await this.renderWithBrowser(url, {
      browserPath,
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    if (!dom.trim()) throw new Error("浏览器未返回网页内容，请改查公开静态来源");
    const extracted = await extractReadableHtmlContent(
      dom,
      url,
      input.includeLinks ?? false,
      input.docsQuery,
    );
    if (!extracted.text.trim() && !extracted.links.length)
      throw new Error("渲染页面无可读正文，请改查公开静态来源");
    const sliced = excerpt(extracted.text, input);
    const rawArtifact = buildRawArtifact(
      url,
      "text/html",
      dom,
      sliced.content,
      sliced.truncated,
      true,
    );
    return {
      url,
      modeUsed: "browser" as const,
      contentType: "text/html",
      title: extracted.title,
      description: extracted.description,
      ...(extracted.author ? { author: extracted.author } : {}),
      ...(extracted.published ? { published: extracted.published } : {}),
      ...sliced,
      links: extracted.links,
      ...(input.docsQuery ? { docsQuery: input.docsQuery } : {}),
      ...(rawArtifact ? { __rawArtifact: rawArtifact } : {}),
    };
  }

  async inspectImages(
    rawInput: z.input<typeof imageInspectInput>,
    options: WebFetchOptions = {},
    signal?: AbortSignal,
  ) {
    const input = imageInspectInput.parse(rawInput);
    const timeoutMs = Math.min(30_000, Math.max(5_000, options.timeoutMs ?? 15_000));
    const maxBytes = 4 * 1024 * 1024;
    const allowedMimes = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    const fetcher = this.request;

    const results = await Promise.all(
      input.urls.map(async (url, idx) => {
        try {
          await assertSafePublicUrl(url, this.resolveDns);
          const timeout = AbortSignal.timeout(timeoutMs);
          const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
          const response = await fetcher(url, {
            method: "GET",
            redirect: "follow",
            signal: combined,
            headers: {
              "User-Agent":
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
              Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
            },
          });
          if (!response.ok) {
            return { url, status: "failed" as const, error: `HTTP ${response.status}` };
          }
          const finalUrl = response.url || url;
          if (finalUrl !== url) {
            await assertSafePublicUrl(finalUrl, this.resolveDns);
          }
          const rawMime =
            (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
          const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
          if (!allowedMimes.has(mimeType)) {
            return {
              url,
              status: "failed" as const,
              error: "返回的内容不是支持的图片格式",
            };
          }
          const bytes = await readLimitedBytes(response, maxBytes + 1);
          if (bytes.byteLength === 0) {
            return { url, status: "failed" as const, error: "图片内容为空" };
          }
          if (bytes.byteLength > maxBytes) {
            return { url, status: "failed" as const, error: "图片超过 4MB 上限" };
          }
          const ext = mimeType.split("/")[1] || "img";
          return {
            url,
            status: "ok" as const,
            mimeType,
            bytes: bytes.byteLength,
            attachment: {
              kind: "image" as const,
              mimeType,
              dataBase64: bytes.toString("base64"),
              fileName: `candidate-${idx + 1}.${ext}`,
            },
          };
        } catch {
          signal?.throwIfAborted();
          return {
            url: null,
            status: "failed" as const,
            error: "无法获取这张图片",
          };
        }
      }),
    );

    const attachments = results.flatMap((r) => (r.status === "ok" ? [r.attachment] : []));
    return {
      untrusted: true,
      ...(input.purpose ? { purpose: input.purpose } : {}),
      loadedCount: attachments.length,
      inspected: results.map((r) =>
        r.status === "ok"
          ? {
              url: r.url,
              status: r.status,
              mimeType: r.mimeType,
              bytes: r.bytes,
              fileName: r.attachment.fileName,
            }
          : { url: r.url, status: r.status, error: r.error },
      ),
      ...(attachments.length ? { __modelAttachments: attachments } : {}),
    };
  }
}

async function readLimitedBytes(response: Response, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = limit - total;
    if (remaining <= 0) {
      await reader.cancel().catch(() => undefined);
      break;
    }
    const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
    chunks.push(Buffer.from(slice));
    total += slice.byteLength;
  }
  return Buffer.concat(chunks, total);
}

export async function callImageInspectMcp(
  client: WebFetchClient,
  options: WebFetchOptions,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  return client.inspectImages(rawArgs as z.input<typeof imageInspectInput>, options, signal);
}

export async function callWebFetchMcp(
  client: WebFetchClient,
  options: WebFetchOptions,
  rawArgs: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const server = new McpServer({ name: "builtin-web-fetch", version: "1.0.0" });
  server.registerTool(
    webFetchName,
    { description: webFetchDescription, inputSchema: webFetchInput },
    async (args) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify(await client.fetchPage(args, options, signal)),
        },
      ],
    }),
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "agent-platform-webfetch-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    const result = await mcpClient.callTool(
      { name: webFetchName, arguments: (rawArgs ?? {}) as Record<string, unknown> },
      CallToolResultSchema,
      signal ? { signal } : undefined,
    );
    const text = (result.content as { type: string; text?: string }[])
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text!)
      .join("\n");
    if (result.isError) throw new Error(text || "web_fetch 调用失败");
    return JSON.parse(text);
  } finally {
    await Promise.allSettled([mcpClient.close(), server.close()]);
  }
}
