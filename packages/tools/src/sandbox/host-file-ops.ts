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
  if (!fs.existsSync(target)) {
    throw new Error(
      `未找到文件：${cleanPath}（请先用 sandbox_grep 或 sandbox_repo_topology 核实真实路径）`,
    );
  }
  const stat = fs.statSync(target);
  if (stat.isDirectory()) {
    throw new Error(
      `路径 ${cleanPath} 是目录，不能用 sandbox_read_file 读取，请改用 sandbox_repo_topology 或指定具体文件`,
    );
  }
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

export function readFilesInHostWorkspace(
  input: {
    cwd?: string | undefined;
    files: ReadonlyArray<{
      path: string;
      startLine?: number | undefined;
      endLine?: number | undefined;
    }>;
  },
  options: HostWorkspaceOptions,
) {
  const cleanCwd = input.cwd?.replace(/^\/+|\/+$/g, "");
  const MAX_BATCH_CHARS = 28_000;
  let usedChars = 0;
  const results: Array<Record<string, unknown>> = [];
  for (const item of input.files.slice(0, 10)) {
    const cleanRel = item.path.replace(/^\/+|\/+$/g, "");
    const joinedPath =
      cleanCwd && !cleanRel.startsWith(`${cleanCwd}/`) ? `${cleanCwd}/${cleanRel}` : cleanRel;
    if (usedChars >= MAX_BATCH_CHARS) {
      results.push({
        path: joinedPath,
        truncated: true,
        error: "已达到单批读取总字符上限，请分批读取",
      });
      continue;
    }
    try {
      const read = readFileInHostWorkspace(
        {
          path: joinedPath,
          startLine: item.startLine,
          endLine: item.endLine ?? (item.startLine ? item.startLine + 199 : 200),
        },
        options,
      );
      const remaining = Math.max(400, MAX_BATCH_CHARS - usedChars);
      const clipped = read.content.length > remaining;
      const content = clipped
        ? `${read.content.slice(0, remaining)}\n...（批量截断）`
        : read.content;
      usedChars += content.length;
      results.push({ ...read, content, truncated: read.truncated || clipped });
    } catch (error) {
      results.push({
        path: joinedPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    ...(cleanCwd ? { cwd: cleanCwd } : {}),
    count: results.length,
    files: results,
  };
}

const GREP_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "bin",
  "obj",
  ".next",
  "coverage",
  "__pycache__",
  ".venv",
]);

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`(?:^|/)${escaped}$`, "i");
}

function parseGitGrepOutput(
  stdout: string,
  maxMatches: number,
  contextLines: number,
): { matches: Array<{ file: string; line: number; text: string }>; truncated: boolean } {
  const matches: Array<{ file: string; line: number; text: string }> = [];
  let truncated = false;
  const lineRe = /^([^:\0]+):(\d+):(.*)$/;
  const ctxRe = /^([^-\0]+)-(\d+)-(.*)$/;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || rawLine === "--") continue;
    const m = lineRe.exec(rawLine) ?? (contextLines > 0 ? ctxRe.exec(rawLine) : null);
    if (!m) continue;
    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }
    matches.push({
      file: m[1]!.replace(/\\/g, "/"),
      line: Number(m[2]),
      text: m[3]!.slice(0, 240),
    });
  }
  return { matches, truncated };
}

export async function grepInHostWorkspace(
  input: {
    cwd: string;
    pattern: string;
    regex?: boolean | undefined;
    ignoreCase?: boolean | undefined;
    glob?: string | undefined;
    contextLines?: number | undefined;
    maxMatches?: number | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
  const workdir = resolveSafeHostPath(options.workspaceDir, cleanCwd);
  if (!fs.existsSync(workdir)) {
    throw new Error(`工作目录不存在：${cleanCwd}`);
  }
  const workdirStat = fs.statSync(workdir);
  const maxMatches = Math.min(100, Math.max(1, input.maxMatches ?? 30));
  const contextLines = Math.min(3, Math.max(0, input.contextLines ?? 0));
  const ignoreCase = input.ignoreCase ?? true;
  const isRegex = input.regex ?? false;
  const workspacePrefix = cleanCwd && cleanCwd !== "." ? `${cleanCwd}/` : "";
  const toWorkspacePath = (rel: string) => {
    const cleanRel = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    return workspacePrefix && !cleanRel.startsWith(workspacePrefix)
      ? `${workspacePrefix}${cleanRel}`
      : cleanRel;
  };

  // Support grepping a single file directly when a file path is passed to cwd.
  if (workdirStat.isFile()) {
    let matcher: RegExp;
    try {
      const src = isRegex ? input.pattern : input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      matcher = new RegExp(src, ignoreCase ? "i" : "");
    } catch (err) {
      throw new Error(`无效的正则表达式：${err instanceof Error ? err.message : String(err)}`);
    }
    const buf = fs.readFileSync(workdir);
    const matches: Array<{ file: string; line: number; text: string }> = [];
    let truncated = false;
    if (!buf.subarray(0, 512).includes(0)) {
      const lines = decodeHostTextFile(buf).split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        if (matcher.test(lines[idx]!)) {
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
          matches.push({ file: cleanCwd, line: idx + 1, text: lines[idx]!.slice(0, 240) });
        }
      }
    }
    return {
      cwd: cleanCwd,
      pattern: input.pattern,
      totalMatches: matches.length,
      truncated,
      matches,
    };
  }

  if (!workdirStat.isDirectory()) {
    throw new Error(`工作目录不存在：${cleanCwd}`);
  }

  if (fs.existsSync(path.join(workdir, ".git"))) {
    const gitArgs = [
      "grep",
      "-n",
      "-I",
      "--no-color",
      isRegex ? "-E" : "-F",
      ...(ignoreCase ? ["-i"] : []),
      ...(contextLines > 0 ? [`-C`, String(contextLines)] : []),
      "-e",
      input.pattern,
      "--",
      ...(input.glob ? [input.glob] : ["."]),
    ];
    const res = await runHostProcess("git", gitArgs, {
      cwd: workdir,
      timeoutMs: 15_000,
      env: buildHostEnv(options.proxyUrl),
      signal,
    });
    // git grep exitCode 1 means "no matches", 0 means "matches found".
    if (res.exitCode === 0 || res.exitCode === 1) {
      const parsed = parseGitGrepOutput(res.stdout, maxMatches, contextLines);
      return {
        cwd: cleanCwd,
        pattern: input.pattern,
        totalMatches: parsed.matches.length,
        truncated: parsed.truncated,
        matches: parsed.matches.map((m) => ({ ...m, file: toWorkspacePath(m.file) })),
      };
    }
  }

  // Fallback for non-git directories: bounded recursive scan with binary & ignore guards.
  let matcher: RegExp;
  try {
    const src = isRegex ? input.pattern : input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    matcher = new RegExp(src, ignoreCase ? "i" : "");
  } catch (err) {
    throw new Error(`无效的正则表达式：${err instanceof Error ? err.message : String(err)}`);
  }
  const globRe = input.glob ? globToRegExp(input.glob) : null;
  const matches: Array<{ file: string; line: number; text: string }> = [];
  let truncated = false;
  let filesScanned = 0;

  const walk = (dir: string, relPrefix: string) => {
    if (truncated || filesScanned >= 1500) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (truncated || filesScanned >= 1500) return;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (GREP_SKIP_DIRS.has(entry.name)) continue;
        walk(full, rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (globRe && !globRe.test(rel)) continue;
      const stat = fs.statSync(full);
      if (stat.size > 512 * 1024) continue;
      filesScanned += 1;
      const buf = fs.readFileSync(full);
      if (buf.subarray(0, 512).includes(0)) continue;
      const lines = decodeHostTextFile(buf).split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        if (matcher.test(lines[idx]!)) {
          if (matches.length >= maxMatches) {
            truncated = true;
            return;
          }
          matches.push({
            file: toWorkspacePath(rel),
            line: idx + 1,
            text: lines[idx]!.slice(0, 240),
          });
        }
      }
    }
  };
  walk(workdir, "");
  return {
    cwd: cleanCwd,
    pattern: input.pattern,
    totalMatches: matches.length,
    truncated,
    matches,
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
