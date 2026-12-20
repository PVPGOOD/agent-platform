import type { z } from "zod";
import type { githubRepoDigestInput } from "./schemas.js";

export interface DigestFetcher {
  getJson<T>(
    path: string,
    token?: string,
    signal?: AbortSignal,
    accept?: string,
  ): Promise<{ ok: true; data: T } | { ok: false; status: number; message: string }>;
}

const IGNORED_TREE_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "bin",
  "obj",
  "target",
  ".next",
  "coverage",
  "__pycache__",
  ".venv",
  "vendor",
]);

function extractMarkdownHeadings(markdown: string, maxHeadings = 14): string[] {
  const headings: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^(#{1,3})\s+(.+?)\s*#*$/.exec(line.trim());
    if (!match) continue;
    const text = match[2]!.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();
    if (text) headings.push(`${match[1]} ${text.slice(0, 80)}`);
    if (headings.length >= maxHeadings) break;
  }
  return headings;
}

function buildCompactAsciiTree(
  rootName: string,
  entries: readonly { path: string; type: string }[],
  maxDepth: number,
  maxLines: number,
): { asciiTree: string; truncated: boolean } {
  const filtered = entries
    .filter((item) => {
      const parts = item.path.split("/");
      return parts.length <= maxDepth && !parts.some((seg) => IGNORED_TREE_SEGMENTS.has(seg));
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  interface TreeNode {
    name: string;
    isDir: boolean;
    children: Map<string, TreeNode>;
  }
  const root: TreeNode = { name: rootName, isDir: true, children: new Map() };
  for (const item of filtered) {
    const parts = item.path.split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      const isDir = i < parts.length - 1 || item.type === "tree";
      let child = cur.children.get(seg);
      if (!child) {
        child = { name: seg, isDir, children: new Map() };
        cur.children.set(seg, child);
      } else if (isDir) {
        child.isDir = true;
      }
      cur = child;
    }
  }

  const lines = [`${rootName}/`];
  let truncated = false;
  const render = (node: TreeNode, prefix: string) => {
    const kids = [...node.children.values()].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (let i = 0; i < kids.length; i++) {
      if (lines.length >= maxLines) {
        truncated = true;
        return;
      }
      const child = kids[i]!;
      const last = i === kids.length - 1;
      lines.push(`${prefix}${last ? "└── " : "├── "}${child.name}${child.isDir ? "/" : ""}`);
      if (child.children.size > 0) {
        render(child, `${prefix}${last ? "    " : "│   "}`);
      }
    }
  };
  render(root, "");
  return { asciiTree: lines.join("\n"), truncated };
}

function classifyMaintenance(lastCommitDate: string | null, commits30d: number): string {
  if (!lastCommitDate) return "empty";
  const ageDays = Math.max(0, Math.round((Date.now() - Date.parse(lastCommitDate)) / 86_400_000));
  if (commits30d >= 10 || ageDays <= 7) return "active";
  if (commits30d >= 2 || ageDays <= 45) return "steady";
  if (ageDays <= 180) return "quiet";
  return "stale";
}

/**
 * Fetches a compact, hash-free single-call digest of a GitHub repository:
 * metadata, top languages, maintenance cadence, recent commit subjects (7-char SHA),
 * latest release, README heading outline, and an ASCII directory tree.
 */
export async function fetchGitHubRepoDigest(
  fetcher: DigestFetcher,
  input: z.infer<typeof githubRepoDigestInput>,
  token?: string,
  signal?: AbortSignal,
) {
  const owner = encodeURIComponent(input.owner);
  const repo = encodeURIComponent(input.repo);
  const commitLimit = input.recentCommits ?? 15;
  const treeDepth = input.treeDepth ?? 2;

  type RawRepo = {
    full_name: string;
    description: string | null;
    default_branch: string;
    stargazers_count: number;
    forks_count: number;
    open_issues_count: number;
    archived: boolean;
    fork: boolean;
    topics?: string[];
    license?: { spdx_id?: string } | null;
    pushed_at: string | null;
    created_at?: string;
    html_url: string;
  };
  type RawCommit = {
    sha: string;
    commit?: { message?: string; author?: { name?: string; date?: string } };
    author?: { login?: string } | null;
  };
  type RawRelease = {
    tag_name: string;
    name: string | null;
    published_at: string | null;
    prerelease: boolean;
  };
  type RawReadme = { content?: string; encoding?: string };
  type RawTree = { tree?: { path: string; type: string }[]; truncated?: boolean };

  const [repoRes, langRes, commitsRes, releaseRes, readmeRes] = await Promise.all([
    fetcher.getJson<RawRepo>(`/repos/${owner}/${repo}`, token, signal),
    fetcher.getJson<Record<string, number>>(`/repos/${owner}/${repo}/languages`, token, signal),
    fetcher.getJson<RawCommit[]>(
      `/repos/${owner}/${repo}/commits?per_page=${commitLimit}`,
      token,
      signal,
    ),
    fetcher.getJson<RawRelease[]>(`/repos/${owner}/${repo}/releases?per_page=1`, token, signal),
    fetcher.getJson<RawReadme>(`/repos/${owner}/${repo}/readme`, token, signal),
  ]);

  if (!repoRes.ok) throw new Error(repoRes.message);
  const meta = repoRes.data;
  const defaultBranch = meta.default_branch || "main";

  // Fetch recursive git tree (paths only, zero blob SHAs emitted) to render quick ASCII layout.
  const treeRes = await fetcher.getJson<RawTree>(
    `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(defaultBranch)}?recursive=1`,
    token,
    signal,
  );
  const rawTree = treeRes.ok ? (treeRes.data.tree ?? []) : [];
  const { asciiTree, truncated: treeTruncated } = buildCompactAsciiTree(
    input.repo,
    rawTree,
    treeDepth,
    70,
  );

  // Detect key architecture/manifest/doc markers from tree without downloading files.
  const keyFiles = rawTree
    .filter((entry) => entry.type === "blob")
    .map((entry) => entry.path)
    .filter((p) => {
      const lower = p.toLowerCase();
      const depth = p.split("/").length;
      if (depth > 3) return false;
      return (
        lower === "package.json" ||
        lower === "pnpm-workspace.yaml" ||
        lower === "cargo.toml" ||
        lower === "go.mod" ||
        lower === "pyproject.toml" ||
        lower === "dockerfile" ||
        lower === "agents.md" ||
        lower.endsWith(".sln") ||
        lower.endsWith(".csproj") ||
        /(?:^|\/)(?:main|index|app|server|program|startup)\.(?:ts|tsx|js|cs|go|py|rs)$/.test(lower)
      );
    })
    .slice(0, 20);

  const commits = commitsRes.ok ? commitsRes.data : [];
  const nowMs = Date.now();
  let commits7d = 0;
  let commits30d = 0;
  const authorCounts = new Map<string, number>();
  for (const c of commits) {
    const date = c.commit?.author?.date;
    if (date) {
      const age = nowMs - Date.parse(date);
      if (age <= 7 * 86_400_000) commits7d++;
      if (age <= 30 * 86_400_000) commits30d++;
    }
    const author = c.author?.login ?? c.commit?.author?.name ?? "unknown";
    authorCounts.set(author, (authorCounts.get(author) ?? 0) + 1);
  }
  const latestCommitAt = commits[0]?.commit?.author?.date ?? meta.pushed_at ?? null;
  const topAuthors = [...authorCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([author, count]) => ({ author, commits: count }));

  const langBytes = langRes.ok ? langRes.data : {};
  const totalBytes = Object.values(langBytes).reduce((sum, n) => sum + n, 0);
  const languages = Object.entries(langBytes)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([lang, bytes]) => ({
      lang,
      sharePercent: totalBytes ? Math.round((bytes / totalBytes) * 1000) / 10 : 0,
    }));

  let readmeOutline: string[] = [];
  if (readmeRes.ok && readmeRes.data.content) {
    const decoded =
      readmeRes.data.encoding === "base64"
        ? Buffer.from(readmeRes.data.content.replace(/\s+/g, ""), "base64").toString("utf8")
        : readmeRes.data.content;
    readmeOutline = extractMarkdownHeadings(decoded);
  }

  const latestRelease =
    releaseRes.ok && releaseRes.data[0]
      ? {
          tag: releaseRes.data[0].tag_name,
          name: releaseRes.data[0].name ?? releaseRes.data[0].tag_name,
          publishedAt: releaseRes.data[0].published_at,
          prerelease: releaseRes.data[0].prerelease,
        }
      : null;

  return {
    repo: meta.full_name,
    createdAt: meta.created_at ?? null,
    url: meta.html_url,
    description: meta.description,
    defaultBranch,
    stars: meta.stargazers_count,
    forks: meta.forks_count,
    openIssues: meta.open_issues_count,
    ...(meta.archived ? { archived: true } : {}),
    ...(meta.fork ? { fork: true } : {}),
    ...(meta.license?.spdx_id ? { license: meta.license.spdx_id } : {}),
    ...(meta.topics?.length ? { topics: meta.topics.slice(0, 8) } : {}),
    languages,
    latestRelease,
    maintenance: {
      status: classifyMaintenance(latestCommitAt, commits30d),
      latestCommitAt,
      sampledCommits: commits.length,
      commits7d,
      commits30d,
      topAuthors,
      recentCommits: commits.slice(0, 8).map((item) => ({
        sha: item.sha.slice(0, 7),
        date: item.commit?.author?.date?.slice(0, 16).replace("T", " ") ?? null,
        author: item.author?.login ?? item.commit?.author?.name ?? "unknown",
        subject: (item.commit?.message ?? "").split("\n")[0]?.slice(0, 96) ?? "",
      })),
    },
    ...(readmeOutline.length ? { readmeOutline } : {}),
    ...(keyFiles.length ? { keyFiles } : {}),
    asciiTree,
    ...(treeTruncated || treeRes.ok === false ? { treeTruncated: true } : {}),
  };
}
