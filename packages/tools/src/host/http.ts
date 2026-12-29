import {
  extractHtmlContent,
  extractReadableHtmlContent,
  sanitizeMarkdownContent,
  stripXmlHtmlText,
} from "../artifacts/content-sanitizer.js";
import { docsLinks } from "../artifacts/docs-links.js";
import { findWebFocus } from "../artifacts/web-evidence.js";
import { parseRssOrAtomItems } from "./rss.js";
import { assertSafePublicUrl } from "./ssrf.js";
import type {
  ExtensionHost,
  HostExtractedHtml,
  HostFetchBytesResponse,
  HostFetchOptions,
  HostFetchResponse,
} from "./types.js";

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 12_000;
const NEUTRAL_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function collectHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

export async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Host fetch response exceeds limit (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  return new TextDecoder().decode(await readBoundedBytes(response, maxBytes));
}

export interface HostHttpOptions {
  fetchImpl?: typeof fetch;
  assertPublicUrl?: (url: URL) => Promise<void>;
  /** Optional allowlist override used strictly for host-configured private endpoints (e.g. localhost MCP). */
  allowConfiguredOrigin?: (origin: string) => boolean;
}

export function createHostHttp(opts?: HostHttpOptions): ExtensionHost["http"] {
  const fetchFn = opts?.fetchImpl ?? fetch;
  const checkUrl =
    opts?.assertPublicUrl ??
    (async (url: URL) => {
      if (opts?.allowConfiguredOrigin?.(url.origin)) return;
      await assertSafePublicUrl(url.href);
    });

  async function requestBytes(
    rawUrl: string,
    options?: HostFetchOptions,
  ): Promise<HostFetchBytesResponse> {
    let url = new URL(rawUrl);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`Unsupported protocol: ${url.protocol}`);
    }
    if (url.username || url.password) {
      throw new Error("URL credentials are not allowed");
    }
    const timeoutMs = Math.min(options?.timeoutMs ?? DEFAULT_TIMEOUT_MS, 60_000);
    const maxBytes = Math.min(options?.maxBytes ?? DEFAULT_MAX_BYTES, 8 * 1024 * 1024);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline;

    for (let hop = 0; hop < 5; hop++) {
      await checkUrl(url);
      const headers: Record<string, string> = {
        "User-Agent": NEUTRAL_USER_AGENT,
        Accept:
          "application/json, application/xml, text/xml, text/html, text/plain;q=0.9, */*;q=0.1",
        ...(options?.headers ?? {}),
      };
      const response = await fetchFn(url.href, {
        method: options?.method ?? "GET",
        headers,
        ...(options?.body !== undefined ? { body: options.body } : {}),
        redirect: "manual",
        signal,
      });
      const location = response.headers.get("location");
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      const contentLength = Number.parseInt(response.headers.get("content-length") ?? "", 10);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        await response.body?.cancel();
        throw new Error(`Host fetch response exceeds limit (${maxBytes} bytes)`);
      }
      const bytes = await readBoundedBytes(response, maxBytes);
      return {
        ok: response.ok,
        status: response.status,
        url: url.href,
        headers: collectHeaders(response.headers),
        bytes,
      };
    }
    throw new Error("Too many redirects");
  }

  return {
    fetchPublicBytes: requestBytes,
    async fetchPublic(rawUrl: string, options?: HostFetchOptions): Promise<HostFetchResponse> {
      const res = await requestBytes(rawUrl, options);
      const text = new TextDecoder().decode(res.bytes);
      return {
        ok: res.ok,
        status: res.status,
        url: res.url,
        headers: res.headers,
        text,
        json: () => JSON.parse(text) as unknown,
      };
    },
  };
}

function normalizeExtracted(raw: {
  title: string | null;
  description: string | null;
  text: string;
  links: Array<{ url: string; text: string }>;
}): HostExtractedHtml {
  return {
    title: raw.title,
    description: raw.description,
    content: raw.text,
    links: raw.links.map((l) => ({ url: l.url, text: l.text })),
    imageCandidates: [],
  };
}

export function createHostText(): ExtensionHost["text"] {
  return {
    stripHtml(raw: string): string {
      return stripXmlHtmlText(raw);
    },
    async extractReadableHtml(
      html: string,
      url: string,
      options?: { includeLinks?: boolean; docsQuery?: string },
    ): Promise<HostExtractedHtml> {
      return normalizeExtracted(
        await extractReadableHtmlContent(
          html,
          url,
          options?.includeLinks ?? true,
          options?.docsQuery,
        ),
      );
    },
    extractHtmlContent(html: string, url: string, includeLinks = true): HostExtractedHtml {
      return normalizeExtracted(extractHtmlContent(html, url, includeLinks));
    },
    sanitizeMarkdown(raw: string): string {
      return sanitizeMarkdownContent(raw);
    },
    parseFeed(xml: string, maxItems?: number) {
      return parseRssOrAtomItems(xml, maxItems);
    },
    findFocus(text: string, focus: string) {
      const found = findWebFocus(text, focus);
      return found ? { index: found.index } : undefined;
    },
    docsLinks(content: string, baseUrl: string, query: string) {
      return docsLinks(content, baseUrl, query).map((item) => ({
        url: item.url,
        title: item.text || item.url,
      }));
    },
  };
}
