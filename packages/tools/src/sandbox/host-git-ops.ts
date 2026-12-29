import fs from "node:fs";
import path from "node:path";
import { sharedWorkspaceRepoLock } from "../concurrency.js";
import { SANDBOX_GIT_INSIGHTS_SCRIPT } from "./git-insights.js";
import {
  buildHostEnv,
  resolveHostWorkspaceRoot,
  resolveSafeHostPath,
  runHostProcess,
  type HostWorkspaceOptions,
} from "./host-env.js";

function scrubSecrets(text: string, ...secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

export async function gitInsightsInHostWorkspace(
  input: {
    cwd: string;
    action: string;
    path?: string | undefined;
    ref?: string | undefined;
    since?: string | undefined;
    until?: string | undefined;
    limit: number;
    unshallow: boolean;
    includeEmail?: boolean | undefined;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const workdir = resolveSafeHostPath(options.workspaceDir, input.cwd);
  return sharedWorkspaceRepoLock.withReadLock(
    workdir,
    async () => {
      if (!fs.existsSync(workdir)) {
        throw new Error(`Git 历史分析失败：工作目录 ${input.cwd} 不存在`);
      }
      const payload = JSON.stringify({
        action: input.action,
        ...(input.path ? { path: input.path } : {}),
        ...(input.ref ? { ref: input.ref } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        limit: input.limit,
        unshallow: input.unshallow,
        ...(input.includeEmail ? { includeEmail: true } : {}),
      });
      const res = await runHostProcess(
        process.execPath,
        ["-e", SANDBOX_GIT_INSIGHTS_SCRIPT, "--", payload],
        {
          cwd: workdir,
          timeoutMs: Math.min(90, Math.max(20, options.timeoutSeconds)) * 1000,
          env: buildHostEnv(options.proxyUrl),
          signal,
        },
      );
      if (res.exitCode !== 0) {
        throw new Error(
          `Git 历史分析失败（请确认 ${input.cwd} 是有效的 git 仓库）：${res.stderr.trim() || res.stdout.trim()}`,
        );
      }
      return JSON.parse(res.stdout) as unknown;
    },
    signal,
  );
}

export async function gitPrepareInHostWorkspace(
  input: {
    cwd: string;
    cloneUrl: string | null;
    baseBranch: string | null;
    branch: string | null;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const root = resolveHostWorkspaceRoot(options.workspaceDir);
  const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
  const targetDir = resolveSafeHostPath(root, cleanCwd);
  return sharedWorkspaceRepoLock.withWriteLock(
    targetDir,
    async () => {
      const env = buildHostEnv(options.proxyUrl);
      const token = options.gitToken?.trim() || "";
      const authB64 = token
        ? Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")
        : "";
      const timeoutMs = Math.max(90_000, options.timeoutSeconds * 1000);

      const runGit = async (args: string[], cwd: string, withAuth = false) => {
        const full =
          withAuth && authB64
            ? [
                "-c",
                `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authB64}`,
                ...args,
              ]
            : args;
        const res = await runHostProcess("git", full, { cwd, timeoutMs, env, signal });
        if (res.exitCode !== 0) {
          const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
          throw new Error(detail || `git ${args[0]} failed (exit ${res.exitCode})`);
        }
        return res.stdout.trim();
      };

      const exists = fs.existsSync(path.join(targetDir, ".git"));
      let beforeSha: string | null = null;
      if (!exists) {
        if (!input.cloneUrl) {
          throw new Error("目标目录尚未初始化 Git 仓库，请提供 repo 参数（owner/repo）");
        }
        if (fs.existsSync(targetDir) && fs.readdirSync(targetDir).length > 0) {
          throw new Error(`目录 ${cleanCwd} 已存在且不是空目录或 Git 仓库，请更换 cwd 目录名`);
        }
        fs.mkdirSync(path.dirname(targetDir), { recursive: true });
        await runGit(
          ["clone", "--depth", "80", "--no-tags", input.cloneUrl, targetDir],
          root,
          true,
        );
      } else {
        const dirty = await runGit(["status", "--porcelain"], targetDir);
        if (dirty) {
          throw new Error("工作区存在未提交改动，请先提交、清理或另选目录");
        }
        if (input.cloneUrl) {
          const existingRemote = (await runGit(["remote", "get-url", "origin"], targetDir))
            .replace(/\.git$/i, "")
            .toLowerCase();
          const expectedRemote = input.cloneUrl.replace(/\.git$/i, "").toLowerCase();
          if (existingRemote && existingRemote !== expectedRemote) {
            throw new Error(
              `目录 ${cleanCwd} 已绑定其他仓库（${existingRemote}），请更换 cwd 目录名`,
            );
          }
        }
        try {
          beforeSha = await runGit(["rev-parse", "HEAD"], targetDir);
        } catch {
          beforeSha = null;
        }
        const isShallow = fs.existsSync(path.join(targetDir, ".git", "shallow"));
        await runGit(
          isShallow
            ? ["fetch", "origin", "--prune", "--depth", "80"]
            : ["fetch", "origin", "--prune"],
          targetDir,
          true,
        );
      }

      let base = input.baseBranch;
      if (!base) {
        try {
          const ref = await runGit(
            ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
            targetDir,
          );
          base = ref.replace(/^origin\//, "");
        } catch {
          base = "main";
        }
      }
      let startPoint = `origin/${base}`;
      try {
        await runGit(["rev-parse", "--verify", startPoint], targetDir);
      } catch {
        startPoint = base;
      }
      const targetBranch = input.branch || base;
      await runGit(["checkout", "-B", targetBranch, startPoint], targetDir);
      const headSha = await runGit(["rev-parse", "HEAD"], targetDir);
      const remoteUrl = await runGit(["remote", "get-url", "origin"], targetDir);
      const upToDate = Boolean(exists && beforeSha && beforeSha === headSha);
      let newCommits = 0;
      if (exists && beforeSha && beforeSha !== headSha) {
        try {
          newCommits =
            Number(await runGit(["rev-list", "--count", `${beforeSha}..${headSha}`], targetDir)) ||
            0;
        } catch {
          newCommits = 0;
        }
      }
      return {
        prepared: true as const,
        cloned: !exists,
        synced: exists,
        upToDate,
        newCommits,
        baseBranch: base,
        branch: targetBranch,
        headSha,
        remoteUrl,
      };
    },
    signal,
  );
}

export async function gitPushInHostWorkspace(
  input: {
    cwd: string;
    baseBranch: string | null;
    commitMessage: string | null;
  },
  options: HostWorkspaceOptions,
  signal?: AbortSignal,
) {
  const cleanCwd = input.cwd.replace(/^\/+|\/+$/g, "");
  const targetDir = resolveSafeHostPath(options.workspaceDir, cleanCwd);
  return sharedWorkspaceRepoLock.withWriteLock(
    targetDir,
    async () => {
      const env = buildHostEnv(options.proxyUrl);
      const token = options.gitToken?.trim() || "";
      const authB64 = token
        ? Buffer.from(`x-access-token:${token}`, "utf8").toString("base64")
        : "";
      const timeoutMs = Math.max(90_000, options.timeoutSeconds * 1000);

      const runGit = async (args: string[], withAuth = false) => {
        const full =
          withAuth && authB64
            ? [
                "-c",
                `http.https://github.com/.extraheader=AUTHORIZATION: basic ${authB64}`,
                ...args,
              ]
            : args;
        const res = await runHostProcess("git", full, { cwd: targetDir, timeoutMs, env, signal });
        if (res.exitCode !== 0) {
          const detail = scrubSecrets(res.stderr.trim() || res.stdout.trim(), token, authB64);
          throw new Error(detail || `git ${args[0]} failed (exit ${res.exitCode})`);
        }
        return res.stdout.trim();
      };

      if (!fs.existsSync(path.join(targetDir, ".git"))) {
        throw new Error("目标目录不是 Git 仓库");
      }
      const branch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
      if (!branch || branch === "HEAD" || ["main", "master"].includes(branch.toLowerCase())) {
        throw new Error(
          `禁止直接推送 ${branch || "HEAD"}，请先切出特性分支（如 feat/... 或 fix/...）`,
        );
      }
      const dirty = await runGit(["status", "--porcelain"]);
      let committed = false;
      if (dirty) {
        if (!input.commitMessage) {
          throw new Error("工作区存在未提交改动，请先 commit 或传入 commitMessage 参数");
        }
        await runGit(["add", "-A"]);
        await runGit([
          "-c",
          "user.name=Agent Platform",
          "-c",
          "user.email=agent-platform@local",
          "commit",
          "-m",
          input.commitMessage,
        ]);
        committed = true;
      }
      let base = input.baseBranch;
      if (!base) {
        try {
          const ref = await runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
          base = ref.replace(/^origin\//, "");
        } catch {
          base = "main";
        }
      }
      if (branch.toLowerCase() === base.toLowerCase()) {
        throw new Error(`禁止直接向基准分支 ${base} 推送或开 PR`);
      }
      const ahead = Number(await runGit(["rev-list", "--count", `origin/${base}..HEAD`]));
      if (!Number.isFinite(ahead) || ahead <= 0) {
        throw new Error(`当前分支 ${branch} 相对 origin/${base} 没有新的提交，无法创建 PR`);
      }
      const remoteUrl = await runGit(["remote", "get-url", "origin"]);
      await runGit(["push", "-u", "origin", `HEAD:refs/heads/${branch}`], true);
      const commitSha = await runGit(["rev-parse", "HEAD"]);
      return {
        branch,
        baseBranch: base,
        commitSha,
        aheadCommits: ahead,
        committed,
        remoteUrl,
      };
    },
    signal,
  );
}
