import fs from "node:fs";
import path from "node:path";
import {
  buildHostEnv,
  detectPatchBinary,
  resolveHostWorkspaceRoot,
  resolveSafeHostPath,
  runHostProcess,
  truncateHostOutput,
  type HostWorkspaceOptions,
} from "./host-env.js";

function decodeHostTextFile(buf: Buffer): string {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const swapped = Buffer.allocUnsafe(buf.length - 2);
    for (let i = 2; i + 1 < buf.length; i += 2) {
      swapped[i - 2] = buf[i + 1]!;
      swapped[i - 1] = buf[i]!;
    }
    return swapped.toString("utf16le");
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^\uFEFF/, "");
  } catch {
    try {
      return new TextDecoder("gb18030").decode(buf).replace(/^\uFEFF/, "");
    } catch {
      return buf.toString("utf8").replace(/^\uFEFF/, "");
    }
  }
}

export function readFileInHostWorkspace(
  input: { path: string; startLine?: number | undefined; endLine?: number | undefined },
  options: HostWorkspaceOptions,
) {
  const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  const raw = decodeHostTextFile(fs.readFileSync(target));
  const lines = raw.split(/\r?\n/);
  const start = Math.max(1, input.startLine ?? 1);
  const end = Math.min(lines.length, input.endLine ?? lines.length);
  const sliced = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join("\n");
  const out = truncateHostOutput(sliced);
  return {
    path: cleanPath,
    totalLines: lines.length,
    startLine: start,
    endLine: end,
    content: out.value,
    truncated: out.truncated,
  };
}

export function writeBytesInHostWorkspace(
  cleanPath: string,
  bytes: Buffer,
  options: HostWorkspaceOptions,
): { path: string; bytes: number } {
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Re-verify after parent creation in case of race/symlink.
  const verified = resolveSafeHostPath(options.workspaceDir, cleanPath);
  fs.writeFileSync(verified, bytes);
  return { path: cleanPath, bytes: bytes.length };
}

export function readBytesInHostWorkspace(cleanPath: string, options: HostWorkspaceOptions): Buffer {
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);
  return fs.readFileSync(target);
}

export async function patchFileInHostWorkspace(
  input: {
    path: string;
    edits?: Array<{ target: string; replacement: string }> | undefined;
    unifiedDiff?: string | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const cleanPath = input.path.replace(/^\/+|\/+$/g, "");
  const target = resolveSafeHostPath(options.workspaceDir, cleanPath);

  if (input.unifiedDiff) {
    const patchBin = detectPatchBinary();
    if (patchBin) {
      const args = ["-p0", "--forward", "--batch"];
      const optionsForPatch = {
        cwd: resolveHostWorkspaceRoot(options.workspaceDir),
        timeoutMs: 20_000,
        env: buildHostEnv(options.proxyUrl),
        signal,
        input: Buffer.from(input.unifiedDiff, "utf8"),
      };
      const check = await runHostProcess(patchBin, [...args, "--dry-run", target], optionsForPatch);
      if (check.exitCode !== 0)
        throw new Error("补丁预检失败：" + (check.stderr || check.stdout).trim());
      const res = await runHostProcess(patchBin, [...args, target], optionsForPatch);
      if (res.exitCode !== 0) {
        throw new Error(
          `应用 unifiedDiff 补丁失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return {
        patched: true,
        path: cleanPath,
        mode: "unifiedDiff" as const,
        output: truncateHostOutput(res.stdout.trim()).value,
      };
    }
    const res = await runHostProcess("git", ["apply", "--whitespace=nowarn", "-"], {
      cwd: resolveHostWorkspaceRoot(options.workspaceDir),
      timeoutMs: 20_000,
      env: buildHostEnv(options.proxyUrl),
      signal,
      input: Buffer.from(input.unifiedDiff, "utf8"),
    });
    if (res.exitCode !== 0) {
      throw new Error(
        `应用 unifiedDiff 补丁失败（${cleanPath}）：${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
    return {
      patched: true,
      path: cleanPath,
      mode: "unifiedDiff" as const,
      output: truncateHostOutput(res.stdout.trim()).value,
    };
  }

  const edits = input.edits ?? [];
  let text = fs.readFileSync(target, "utf8");
  for (let i = 0; i < edits.length; i++) {
    if (!text.includes(edits[i]!.target)) {
      throw new Error(`修补文件失败（${cleanPath}）：Edit #${i + 1} target not found`);
    }
  }
  let replacements = 0;
  for (const edit of edits) {
    const parts = text.split(edit.target);
    replacements += parts.length - 1;
    text = parts.join(edit.replacement);
  }
  fs.writeFileSync(target, text, "utf8");
  return {
    patched: true as const,
    appliedEdits: edits.length,
    replacements,
    bytes: Buffer.byteLength(text, "utf8"),
    path: cleanPath,
    mode: "edits" as const,
  };
}
