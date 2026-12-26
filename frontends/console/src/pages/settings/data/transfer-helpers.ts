import type { DataDomain, DataExportBundle, DataImportResult } from "@agent-platform/api-contracts";

/** Cloudflare Tunnel (Free/Pro) enforces a 100 MB request body limit and 100 s origin timeout. */
export const CLOUDFLARE_TUNNEL_BODY_LIMIT_BYTES = 100 * 1000 * 1000;
export const CLOUDFLARE_SAFE_UPLOAD_BYTES = 95 * 1024 * 1024;
export const CHUNK_DOMAIN_THRESHOLD_BYTES = 12 * 1024 * 1024;

export const HIGH_VALUE_DOMAINS: readonly DataDomain[] = ["config", "identities", "memory", "chat"];
export const LOW_VALUE_DOMAINS: readonly DataDomain[] = ["usage", "knowledge", "audit"];
export const DEFAULT_SELECTED: readonly DataDomain[] = HIGH_VALUE_DOMAINS;
export const DOMAIN_ORDER: readonly DataDomain[] = [...HIGH_VALUE_DOMAINS, ...LOW_VALUE_DOMAINS];
/** Import order keeps referenced parent domains (chat/messages) before dependent domains (memory/knowledge). */
export const IMPORT_DOMAIN_ORDER: readonly DataDomain[] = [
  "config",
  "identities",
  "chat",
  "memory",
  "knowledge",
  "usage",
  "audit",
];

export type ExportState =
  | { phase: "idle" }
  | { phase: "exporting"; receivedBytes: number; totalBytes: number | null }
  | { phase: "compressing"; rawBytes: number }
  | {
      phase: "done";
      fileName: string;
      rawBytes: number;
      finalBytes: number;
      compressed: boolean;
      domainCount: number;
      finishedAt: string;
    }
  | { phase: "failed"; error: string };

export type ImportState =
  | { phase: "idle" }
  | { phase: "reading"; fileName: string }
  | { phase: "preview_ready"; fileName: string }
  | {
      phase: "compressing" | "uploading" | "applying";
      fileName: string;
      loaded: number;
      total: number;
      rawBytes: number;
      wireBytes: number;
      batchIndex?: number;
      batchTotal?: number;
      batchLabel?: string;
    }
  | { phase: "applied"; fileName: string; result: DataImportResult; finishedAt: string }
  | { phase: "rolled_back"; fileName: string; backupFileName: string; finishedAt: string }
  | { phase: "failed"; fileName?: string; error: string };

export interface ImportDraft {
  fileName: string;
  fileBytes: number;
  compressedInput: boolean;
  bundle: DataExportBundle;
  domains: DataDomain[];
  selected: DataDomain[];
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const unit = bytes < 1024 ** 2 ? "KiB" : "MiB";
  return `${(bytes / (unit === "KiB" ? 1024 : 1024 ** 2)).toLocaleString("zh-CN", { maximumFractionDigits: 1 })} ${unit}`;
}

export function triggerDownload(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function gzipCompress(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== "function") return null;
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function readMaybeGzipText(
  file: File,
): Promise<{ text: string; compressed: boolean }> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const isGzip =
    file.name.toLowerCase().endsWith(".gz") ||
    (buf.byteLength >= 2 && buf[0] === 0x1f && buf[1] === 0x8b);
  if (!isGzip) {
    return { text: new TextDecoder().decode(buf), compressed: false };
  }
  if (typeof DecompressionStream !== "function") {
    throw new Error("当前浏览器不支持 gzip 解压，请先本地解压为 .json 后再导入。");
  }
  const stream = new Blob([buf as unknown as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  return { text: await new Response(stream).text(), compressed: true };
}

export function countBundleDomain(bundle: DataExportBundle, domain: DataDomain): number {
  return Object.values(bundle.domains[domain] ?? {}).reduce((sum, rows) => sum + rows.length, 0);
}

export function estimateBundleBytes(
  bundle: DataExportBundle,
  domains: readonly DataDomain[],
): number {
  const subset: Record<string, unknown> = {};
  for (const domain of domains) {
    if (bundle.domains[domain]) subset[domain] = bundle.domains[domain];
  }
  return new TextEncoder().encode(JSON.stringify(subset)).byteLength;
}

export function memoryBreakdownSummary(bundle: DataExportBundle): string | null {
  const mem = bundle.domains.memory;
  if (!mem) return null;
  const items = mem.memory_items?.length ?? 0;
  const versions = mem.memory_versions?.length ?? 0;
  const evidence = mem.memory_evidence?.length ?? 0;
  return `记忆条目 ${items.toLocaleString("zh-CN")} · 版本 ${versions.toLocaleString("zh-CN")} · 证据 ${evidence.toLocaleString("zh-CN")}`;
}
