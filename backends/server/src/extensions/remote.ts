import { cpSync, renameSync, rmSync } from "node:fs";
import { ALLOWED_GITHUB_ORIGINS } from "./types.js";
import { MAX_PACK_ARCHIVE_BYTES, NEUTRAL_USER_AGENT } from "./manifest.js";

export function replaceDir(src: string, dest: string): void {
  rmSync(dest, { recursive: true, force: true });
  try {
    renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EXDEV" && code !== "EACCES") throw err;
    // Windows AV/indexer can briefly hold directory handles during rename; fall back to copy+remove.
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

export function assertAllowedExtensionUrl(rawUrl: string, allowLoopbackFetch = false): URL {
  const url = new URL(rawUrl);
  if (url.username || url.password) throw new Error("Credentials in URL not allowed");
  if (allowLoopbackFetch && ["127.0.0.1", "localhost", "::1"].includes(url.hostname)) {
    return url;
  }
  if (!ALLOWED_GITHUB_ORIGINS.has(url.origin)) {
    throw new Error(`Disallowed extension download origin: ${url.origin}`);
  }
  return url;
}

export async function safeExtensionFetch(
  fetchFn: typeof fetch,
  rawUrl: string,
  accept: string,
  options: { timeoutMs?: number; allowLoopbackFetch?: boolean } = {},
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  let url = assertAllowedExtensionUrl(rawUrl, options.allowLoopbackFetch);
  for (let hop = 0; hop < 5; hop++) {
    const response = await fetchFn(url.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "User-Agent": NEUTRAL_USER_AGENT,
        Accept: accept,
      },
    });
    if (response.ok) return response;
    const loc = response.headers.get("location");
    if (loc && [301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      url = assertAllowedExtensionUrl(new URL(loc, url).href, options.allowLoopbackFetch);
      continue;
    }
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  throw new Error("Too many redirects");
}

export async function readBoundedArchiveBytes(response: Response): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        received += value.byteLength;
        if (received > MAX_PACK_ARCHIVE_BYTES) {
          throw new Error(`Archive size exceeds limit (${MAX_PACK_ARCHIVE_BYTES} bytes)`);
        }
        chunks.push(value);
      }
    }
  } else {
    const fallback = new Uint8Array(await response.arrayBuffer());
    received = fallback.byteLength;
    if (received > MAX_PACK_ARCHIVE_BYTES) {
      throw new Error(`Archive size exceeds limit (${MAX_PACK_ARCHIVE_BYTES} bytes)`);
    }
    chunks.push(fallback);
  }
  const archiveBytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    archiveBytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return archiveBytes;
}
