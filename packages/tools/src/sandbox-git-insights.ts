/**
 * Self-contained Node.js script executed inside the Alpine sandbox container
 * to analyze full `.git` history (earliest maintenance date, authors, monthly activity,
 * file hotspots, and single-file history), auto-unshallowing shallow clones when needed.
 */
export const SANDBOX_GIT_INSIGHTS_SCRIPT = String.raw`
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const payload = JSON.parse(process.argv[1] || "{}");
const action = payload.action || "overview";
const targetPath = (payload.path || "").replace(/^\/+|\/+$/g, "");
const since = payload.since || "";
const until = payload.until || "";
const limit = Math.max(1, Math.min(100, Number(payload.limit) || 20));
const autoUnshallow = payload.unshallow !== false;

function git(args, allowFail = false) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    throw new Error((err && err.stderr ? String(err.stderr) : String(err)).trim());
  }
}

const inside = git(["rev-parse", "--is-inside-work-tree"], true);
if (inside !== "true") {
  throw new Error("当前目录不是 git 仓库");
}

let isShallow = git(["rev-parse", "--is-shallow-repository"], true) === "true";
let unshallowNote = undefined;
if (isShallow && autoUnshallow) {
  const fetched = git(["fetch", "--unshallow"], true);
  if (fetched !== null) {
    isShallow = false;
    unshallowNote = "检测到浅克隆，已自动执行 git fetch --unshallow 拉取完整历史";
  } else {
    unshallowNote = "当前为浅克隆且自动 unshallow 失败，统计仅覆盖本地已有提交";
  }
}

const rangeArgs = [];
if (since) rangeArgs.push("--since=" + since);
if (until) rangeArgs.push("--until=" + until);
const pathArgs = targetPath ? ["--", targetPath] : [];

function parseCommitLines(raw) {
  if (!raw) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => {
    const [sha, iso, author, email, ...rest] = line.split("\t");
    return { sha, date: iso, author, email, subject: rest.join("\t") };
  });
}

function getFirstCommit(extraArgs) {
  const raw = git(["log", "--format=%H%x09%aI%x09%an%x09%ae%x09%s", ...extraArgs], true);
  if (!raw) return null;
  const lines = raw.split(/\r?\n/).filter(Boolean);
  return parseCommitLines(lines[lines.length - 1])[0] || null;
}

if (action === "overview") {
  const totalCommits = Number.parseInt(git(["rev-list", "--count", "HEAD", ...rangeArgs, ...pathArgs], true) || "0", 10);
  const firstCommit = getFirstCommit([...rangeArgs, ...pathArgs]);
  const latestRaw = git(["log", "-n", "1", "--format=%H%x09%aI%x09%an%x09%ae%x09%s", ...rangeArgs, ...pathArgs], true);
  const latestCommit = parseCommitLines(latestRaw)[0] || null;
  let spanDays = 0;
  if (firstCommit && latestCommit) {
    spanDays = Math.max(0, Math.round((Date.parse(latestCommit.date) - Date.parse(firstCommit.date)) / 86400000));
  }
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], true) || "HEAD";
  const branches = (git(["branch", "-r"], true) || "").split(/\r?\n/).filter(Boolean).length;
  const tags = (git(["tag"], true) || "").split(/\r?\n/).filter(Boolean).length;

  const shortlog = (git(["shortlog", "-sne", "HEAD", ...rangeArgs, ...pathArgs], true) || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(.+?)\s+<([^>]+)>$/);
      return m ? { commits: Number.parseInt(m[1], 10), author: m[2], email: m[3] } : null;
    })
    .filter(Boolean);

  process.stdout.write(JSON.stringify({
    action,
    root: path.basename(process.cwd()),
    branch,
    isShallow,
    ...(unshallowNote ? { note: unshallowNote } : {}),
    totalCommits,
    remoteBranches: branches,
    tags,
    firstCommit,
    latestCommit,
    maintenanceSpanDays: spanDays,
    topAuthors: shortlog,
  }));
  process.exit(0);
}

if (action === "authors") {
  const raw = git(["log", "--format=%aI%x09%an%x09%ae", ...rangeArgs, ...pathArgs], true) || "";
  const map = new Map();
  let total = 0;
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    const [date, author, email] = line.split("\t");
    total++;
    const key = author || email || "unknown";
    const cur = map.get(key) || { author: key, email, commits: 0, firstCommitAt: date, latestCommitAt: date };
    cur.commits++;
    if (date < cur.firstCommitAt) cur.firstCommitAt = date;
    if (date > cur.latestCommitAt) cur.latestCommitAt = date;
    map.set(key, cur);
  }
  const authors = [...map.values()]
    .sort((a, b) => b.commits - a.commits)
    .slice(0, limit)
    .map((a) => ({ ...a, sharePercent: total ? Math.round((a.commits / total) * 1000) / 10 : 0 }));
  process.stdout.write(JSON.stringify({ action, isShallow, totalCommits: total, uniqueAuthors: map.size, authors }));
  process.exit(0);
}

if (action === "activity") {
  const raw = git(["log", "--format=%aI", ...rangeArgs, ...pathArgs], true) || "";
  const byMonth = new Map();
  let total = 0;
  let last30Days = 0;
  const cutoff = Date.now() - 30 * 86400000;
  for (const date of raw.split(/\r?\n/).filter(Boolean)) {
    total++;
    const month = date.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) || 0) + 1);
    if (Date.parse(date) >= cutoff) last30Days++;
  }
  const months = [...byMonth.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, commits]) => ({ month, commits }));
  const peak = [...months].sort((a, b) => b.commits - a.commits)[0] || null;
  process.stdout.write(JSON.stringify({
    action,
    isShallow,
    totalCommits: total,
    last30DaysCommits: last30Days,
    peakMonth: peak,
    monthly: months,
  }));
  process.exit(0);
}

if (action === "hotspots") {
  const raw = git(["log", "--name-only", "--pretty=format:", ...rangeArgs, ...pathArgs], true) || "";
  const counts = new Map();
  for (const line of raw.split(/\r?\n/)) {
    const file = line.trim();
    if (!file) continue;
    counts.set(file, (counts.get(file) || 0) + 1);
  }
  const files = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([file, touches]) => ({ file, touches }));
  process.stdout.write(JSON.stringify({ action, isShallow, uniqueFilesTouched: counts.size, hotspots: files }));
  process.exit(0);
}

if (action === "file_history") {
  if (!targetPath) throw new Error("file_history 操作需要提供 path");
  const totalTouches = Number.parseInt(git(["rev-list", "--count", "HEAD", ...rangeArgs, "--", targetPath], true) || "0", 10);
  const createdCommit = getFirstCommit(["--follow", "--", targetPath]);
  const recentRaw = git(["log", "--follow", "-n", String(limit), "--format=%H%x09%aI%x09%an%x09%ae%x09%s", ...rangeArgs, "--", targetPath], true);
  process.stdout.write(JSON.stringify({
    action,
    path: targetPath,
    isShallow,
    totalTouches,
    createdCommit,
    recentCommits: parseCommitLines(recentRaw),
  }));
  process.exit(0);
}

throw new Error("不支持的 action: " + action);
`;
