import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  maxUploadBytes as maxBytes,
  maxInlineImageBytes as maxImage,
  type SimulatorMessage,
} from "@agent-platform/api-contracts";
import type { MediaSegment } from "@agent-platform/protocol";
import { assertSafePublicUrl } from "@agent-platform/tools/host";
import { connectorHttpUrl, type ConnectorManager } from "./connectors/manager.js";
import { HttpError } from "./errors.js";
import type { SandboxMcpConfiguration } from "./sandbox-mcp.js";

function imageType(bytes: Buffer) {
  const header = bytes.toString("hex", 0, 12);
  if (header.startsWith("89504e470d0a1a0a")) return "image/png";
  if (header.startsWith("ffd8ff")) return "image/jpeg";
  if (/^474946383[79]61/.test(header)) return "image/gif";
  if (/^52494646.{8}57454250/.test(header)) return "image/webp";
  return undefined;
}

async function download(url: URL, token: string | undefined, signal: AbortSignal) {
  const res = await fetch(url, {
    redirect: "error",
    headers: token ? { authorization: "Bearer " + token } : {},
    signal,
  });
  if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw new Error("Media unavailable");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Media too large");
    chunks.push(chunk);
  }
  if (!size) throw new Error("Empty media");
  return Buffer.concat(chunks, size);
}

export class InboundMedia {
  // Only hold paths between simulator submission and the corresponding mock event.
  private readonly pending = new Map<string, string>();
  constructor(
    private readonly root: string,
    private readonly sandbox: SandboxMcpConfiguration,
    private readonly connector: ConnectorManager,
  ) {}
  private directory(id: string) {
    return join(this.root, createHash("sha256").update(id).digest("hex"));
  }
  async local(id: string, mediaId: string) {
    if (!id.startsWith("mock-") || !/^[a-f0-9]{32}$/.test(mediaId)) return;
    const bytes = await readFile(join(this.directory(id), mediaId)).catch(() => undefined);
    if (bytes) return { bytes, mimeType: imageType(bytes) ?? "application/octet-stream" };
  }
  async saveLocal(id: string, bytes: Buffer, mimeType?: string) {
    if (!id.startsWith("mock-"))
      throw new Error("Local media is only supported for mock connectors");
    const dir = this.directory(id);
    await mkdir(dir, { recursive: true });
    const mediaId = randomUUID().replaceAll("-", "");
    await writeFile(join(dir, mediaId), bytes, { flag: "wx", mode: 0o600 });
    return {
      mediaId,
      size: bytes.length,
      mimeType: imageType(bytes) ?? mimeType ?? "application/octet-stream",
    };
  }
  async upload(id: string, uploads: SimulatorMessage["uploads"]) {
    if (!uploads?.length) return {};
    let total = 0;
    const inputs = uploads.map(({ fileName, dataBase64 }) => {
      const bytes = Buffer.from(dataBase64, "base64");
      total += bytes.length;
      const mimeType = bytes.length <= maxImage ? imageType(bytes) : undefined;
      if (!bytes.length || bytes.toString("base64") !== dataBase64)
        throw new HttpError(400, "INVALID_MEDIA", "附件为空或编码无效");
      if (total > maxBytes)
        throw new HttpError(413, "MEDIA_TOO_LARGE", "附件合计超过 100 MB，请减少附件后重试");
      return { bytes, fileName, mimeType };
    });
    const media: MediaSegment[] = [];
    const dir = this.directory(id);
    await mkdir(dir, { recursive: true });
    const signal = AbortSignal.timeout(120_000);
    for (const { bytes, fileName, mimeType } of inputs) {
      const mediaId = randomUUID().replaceAll("-", "");
      if (!mimeType) {
        const path = await this.sandbox.stageAttachment(fileName, bytes, signal).catch((error) => {
          if (error instanceof HttpError) throw error;
          throw new HttpError(
            503,
            "SANDBOX_WRITE_FAILED",
            "附件写入沙箱失败，请检查工作区状态后重试",
          );
        });
        if (this.pending.size >= 256) this.pending.delete(this.pending.keys().next().value!);
        this.pending.set(join(dir, mediaId), path);
      }
      await writeFile(join(dir, mediaId), bytes, { flag: "wx", mode: 0o600 });
      media.push({
        type: "media",
        kind: mimeType ? "image" : "file",
        fileName,
        mediaId,
        size: bytes.length,
        mimeType: mimeType ?? "application/octet-stream",
      });
    }
    return { media };
  }

  async resolve(id: string, seg: MediaSegment, parent: AbortSignal) {
    parent.throwIfAborted();
    if ((seg.size ?? 0) > maxBytes) throw new Error("Media too large");
    const signal = AbortSignal.any([parent, AbortSignal.timeout(120_000)]);
    if (seg.mediaId && /^[a-f0-9]{32}$/.test(seg.mediaId)) {
      const key = join(this.directory(id), seg.mediaId);
      const path = this.pending.get(key);
      if (path) {
        this.pending.delete(key);
        return { path };
      }
    }
    const local = seg.mediaId ? await this.local(id, seg.mediaId) : undefined;
    const bytes = local?.bytes ?? (await this.remote(id, seg, signal));
    const mimeType = imageType(bytes);
    if (mimeType && bytes.length <= maxImage)
      return { mimeType, dataBase64: bytes.toString("base64") };
    return { path: await this.sandbox.stageAttachment(seg.fileName ?? "file", bytes, signal) };
  }
  private async remote(id: string, seg: MediaSegment, signal: AbortSignal) {
    const endpoint = this.connector.endpoint(id);
    const base = endpoint ? connectorHttpUrl(endpoint) : undefined;
    const url = seg.url ?? seg.sourceUrl;
    if (endpoint && base) {
      const prefix = base.href.replace(/\/+$/, "") + "/media/";
      if (seg.mediaId && /^[a-f0-9]{16,40}$/i.test(seg.mediaId))
        return download(new URL(prefix + seg.mediaId), endpoint.token, signal);
      if (
        url &&
        url.startsWith(prefix) &&
        /^[\w.-]+$/.test(url.slice(prefix.length)) &&
        new URL(url).href === url
      )
        return download(new URL(url), endpoint.token, signal);
    }
    if (!url) throw new Error("Missing connector media");
    return download(await assertSafePublicUrl(url), undefined, signal);
  }
}
