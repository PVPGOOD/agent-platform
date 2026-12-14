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

const execFileAsync = promisify(execFile);

export const webFetchName = "web_fetch";
export const webFetchDescription =
  "抓取指定公开网页（如项目官网、官方定价页 pricing、发布公告、在线文档或技术博客）的完整正文内容与关键链接。默认自动模式先走快速 HTTP 抓取，遇到 JS 渲染的 SPA 页面或反爬拦截时自动回退无头浏览器渲染；在 web_search / info_digest / info_search 挖到官方一手链接但摘要不全时，优先用本工具深入核实完整表格、价格与日期。";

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
    .describe("返回正文最大字符数，默认 12000"),
  includeLinks: z.boolean().optional().describe("是否提取页面内关键链接（最多 25 条），默认 true"),
});

export const webFetchSchema = (() => {
  const { $schema: _, ...rest } = z.toJSONSchema(webFetchInput, { io: "input" });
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

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const num = Number(code);
      return Number.isFinite(num) && num > 0 && num < 0x10ffff ? String.fromCodePoint(num) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const num = parseInt(hex, 16);
      return Number.isFinite(num) && num > 0 && num < 0x10ffff ? String.fromCodePoint(num) : "";
    });
}

export function extractHtmlContent(
  html: string,
  baseUrl: string,
  includeLinks: boolean,
): {
  title: string | null;
  description: string | null;
  text: string;
  links: { text: string; url: string }[];
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]
    ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim())
    : null;

  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([\s\S]*?)["'][^>]*>/i) ??
    html.match(/<meta[^>]+content=["']([\s\S]*?)["'][^>]+name=["']description["'][^>]*>/i);
  const description = descMatch?.[1]
    ? decodeHtmlEntities(descMatch[1].replace(/\s+/g, " ").trim())
    : null;

  const links: { text: string; url: string }[] = [];
  if (includeLinks) {
    const seen = new Set<string>();
    const linkRegex = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(html)) !== null && links.length < 25) {
      const rawHref = match[1]?.trim();
      if (!rawHref || /^(javascript|mailto|tel|data):/i.test(rawHref)) continue;
      let resolved: string;
      try {
        resolved = new URL(rawHref, baseUrl).href;
      } catch {
        continue;
      }
      if (!/^https?:\/\//i.test(resolved) || seen.has(resolved)) continue;
      const label = decodeHtmlEntities(
        match[2]!
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      );
      if (!label || label.length > 100) continue;
      seen.add(resolved);
      links.push({ text: label, url: resolved });
    }
  }

  let body = html;
  const mainMatch =
    body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ??
    body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (mainMatch?.[1] && mainMatch[1].length > 200) {
    body = mainMatch[1];
  } else {
    const bodyMatch = body.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    if (bodyMatch?.[1]) body = bodyMatch[1];
  }

  const cleaned = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|svg|noscript|iframe|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
      const heading = decodeHtmlEntities(
        String(inner)
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      );
      return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "";
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|hr)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|blockquote|pre|tr|table|ul|ol|header|footer)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  const text = decodeHtmlEntities(cleaned)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, description, text, links };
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

  async fetchPage(
    rawInput: z.infer<typeof webFetchInput>,
    options: WebFetchOptions = {},
    signal?: AbortSignal,
  ) {
    const input = webFetchInput.parse(rawInput);
    const mode = input.mode ?? "auto";
    const maxChars = input.maxChars ?? 12_000;
    const includeLinks = input.includeLinks !== false;
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 20_000, 5_000), 60_000);
    const allowBrowser = options.enableBrowserFallback !== false;

    const safeInitial = await assertSafePublicUrl(input.url, this.resolveDns);

    if (mode === "browser") {
      return this.fetchViaBrowser(
        safeInitial.href,
        maxChars,
        includeLinks,
        options,
        timeoutMs,
        signal,
      );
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
          accept:
            "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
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
          return this.fetchViaBrowser(
            currentUrl.href,
            maxChars,
            includeLinks,
            options,
            timeoutMs,
            signal,
          );
        }
      }
      throw new Error(`目标网页返回 HTTP ${response.status}`);
    }

    const contentType = (response.headers.get("content-type") ?? "text/plain").toLowerCase();
    const rawBuffer = await readLimitedBytes(response, MAX_RESPONSE_BYTES);
    const rawText = rawBuffer.toString("utf8");

    if (!contentType.includes("html") && !contentType.includes("xhtml")) {
      const truncated = rawText.length > maxChars;
      return {
        url: currentUrl.href,
        modeUsed: "http" as const,
        contentType,
        title: null,
        description: null,
        truncated,
        content: truncated ? `${rawText.slice(0, maxChars)}\n...(truncated)` : rawText,
        links: [] as { text: string; url: string }[],
      };
    }

    const extracted = extractHtmlContent(rawText, currentUrl.href, includeLinks);
    if (mode === "auto" && allowBrowser && looksLikeSpaShell(rawText, extracted.text)) {
      const browser = detectHeadlessBrowser(options.browserPath);
      if (browser) {
        return this.fetchViaBrowser(
          currentUrl.href,
          maxChars,
          includeLinks,
          options,
          timeoutMs,
          signal,
        );
      }
    }

    const truncated = extracted.text.length > maxChars;
    return {
      url: currentUrl.href,
      modeUsed: "http" as const,
      contentType,
      title: extracted.title,
      description: extracted.description,
      truncated,
      content: truncated ? `${extracted.text.slice(0, maxChars)}\n...(truncated)` : extracted.text,
      links: extracted.links,
    };
  }

  private async fetchViaBrowser(
    url: string,
    maxChars: number,
    includeLinks: boolean,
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
    const extracted = extractHtmlContent(dom, url, includeLinks);
    const truncated = extracted.text.length > maxChars;
    return {
      url,
      modeUsed: "browser" as const,
      contentType: "text/html",
      title: extracted.title,
      description: extracted.description,
      truncated,
      content: truncated ? `${extracted.text.slice(0, maxChars)}\n...(truncated)` : extracted.text,
      links: extracted.links,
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
