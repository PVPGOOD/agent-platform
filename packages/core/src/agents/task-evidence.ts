import { webEvidence, type WebEvidenceExcerpt } from "@agent-platform/tools";
// Capture the tool's actual numbered lines before a worker can paraphrase or omit them.
function documentExcerpt(data: Record<string, unknown>, task: string) {
  if (
    typeof data.path !== "string" ||
    !/\.md$/i.test(data.path) ||
    typeof data.content !== "string"
  )
    return;
  const lines = data.content.split("\n");
  const headings = lines.flatMap((line, index) => {
    const title = line.match(/^(?:\d+:\s*)?#{1,6}\s+(.+)$/)?.[1]?.trim();
    return title ? [{ index, title }] : [];
  });
  const match = headings
    .filter(({ title }) => title.length >= 3 && task.includes(title.toLowerCase()))
    .sort((a, b) => b.title.length - a.title.length)[0];
  const intro = /(?:^|\/)readme\.md$/i.test(data.path) && data.startLine === 1;
  if (!match && !intro) return;
  const start = match?.index ?? 0;
  const stop = match ? headings.find((h) => h.index > start)?.index : 12;
  const text = lines
    .slice(start, stop)
    .join("\n")
    .trim()
    .slice(0, match ? 640 : 360);
  if (text) return { path: data.path.slice(0, 240), text, matched: Boolean(match) };
}

// Preserve the column labels with each numeric row. A page title or an empty
// leaderboard skeleton must never count as a measured result.
function tableSample(content: string, task: string) {
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\||\|$/g, "")
      .split(/(?<!\\)\|/)
      .map((c) => c.trim());
  const lines = content.split(/\r?\n/);
  const normalize = (value: string) => value.toLowerCase().replace(/[‑–—‐]/g, "-");
  const terms = new Set(normalize(task).match(/[a-z][a-z0-9-]{2,}|[\u4e00-\u9fff]{2,6}/g) ?? []);
  const samples: {
    header: string[];
    values: string[];
    line: number;
    section?: string;
    relevance: number;
  }[] = [];
  let header: string[] = [];
  let section = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    const title = line.match(/^#{1,6}\s+(.+)/)?.[1];
    if (title) section = title.slice(0, 120);
    if (!line.includes("|")) {
      header = [];
      continue;
    }
    const row = cells(line);
    if (row.length >= 2 && row.every((c) => /^:?-{2,}:?$/.test(c))) {
      header = cells(lines[i - 1] ?? "");
      if (header.length !== row.length || !header.some(Boolean)) header = [];
      continue;
    }
    if (
      !header.length ||
      row.length !== header.length ||
      !row[0] ||
      !row.slice(1).some((c) => /\d/.test(c))
    )
      continue;
    if (header.join("").length + line.length > 560) continue;
    const key = normalize(header.join(" ") + " " + line);
    const label = normalize(row[0]);
    // Repeated model headers must not crowd a requested metric out of the sample.
    let relevance = 0;
    for (const term of terms) relevance += label.includes(term) ? 4 : key.includes(term) ? 1 : 0;
    samples.push({ header, values: row, line: i + 1, ...(section ? { section } : {}), relevance });
  }
  return samples
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 3)
    .map(({ relevance: _, ...sample }) => sample);
}

/** Carry observed tool coverage alongside model prose, including calls nested in tool_exec. */
export class TaskEvidence {
  private readonly task: string;
  private readonly observedPercentages = new Set<number>();

  // Presence is a necessary check for quoting a score, never proof of its attribution.
  scoreGaps(report: string) {
    if (!this.pages.size) return {};
    const gaps = new Set<string>();
    for (const match of report.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)) {
      if (!this.observedPercentages.has(Number(match[1]))) gaps.add(match[0]);
    }
    return gaps.size
      ? {
          unverifiedPercentages: [...gaps].slice(0, 16),
          notice: "这些百分数未在本次取回的网页正文中出现。回查原文前不得作为实测成绩复述。",
        }
      : {};
  }
  private readonly excerpts = new Map<string, { path: string; text: string; matched: boolean }>();
  private readonly pages = new Map<
    string,
    { recordId: string; url: string; truncated: boolean; rows: ReturnType<typeof tableSample> }
  >();
  constructor(
    task = "",
    private readonly benchmark = false,
  ) {
    this.task = task.toLowerCase();
  }

  readonly records = new Set<string>();
  private readonly searches: {
    cwd: string;
    query: string;
    action: "find_symbol" | "references";
    matches: number;
  }[] = [];
  private readonly history: Record<string, unknown>[] = [];
  private readonly documents: Record<string, unknown>[] = [];
  private readonly filePaths = new Set<string>();
  private readFiles = 0;
  private failedReads = 0;
  private readonly releases = new Map<
    string,
    { recordId: string; repo: string; returned: number; hasMore: boolean }
  >();
  private readonly partialRecords = new Set<string>();

  private readonly sources = new Map<
    string,
    WebEvidenceExcerpt & { kind: string; recordId?: string }
  >();
  digestReady = false;
  observe(name: string, args: unknown, output: unknown, recordId?: string, visible = true) {
    if (recordId) this.records.add(recordId);
    if (name === "sandbox_read_file") {
      this.readFiles++;
      if (output && typeof output === "object") {
        const path = (output as { path?: unknown }).path;
        if (typeof path === "string" && this.filePaths.size < 16)
          this.filePaths.add(path.slice(0, 180));
        const excerpt = documentExcerpt(output as Record<string, unknown>, this.task);
        if (excerpt && (excerpt.matched || !this.excerpts.has(excerpt.path)))
          this.excerpts.set(excerpt.path, excerpt);
      }
      return;
    }
    if (!output || typeof output !== "object") return;
    const data = output as Record<string, unknown>;
    if (["web_fetch", "web_search", "info_digest", "info_search"].includes(name)) {
      const page = name === "web_fetch",
        feed = name.startsWith("info_");
      const kind = page ? "page" : feed ? "feedSummary" : "searchSummary";
      const field = feed ? "items" : data.sources ? "sources" : "results";
      const focus = (args as { focus?: unknown } | null)?.focus;
      const hits = webEvidence(
        name,
        data,
        typeof focus === "string" ? [focus.trim().toLowerCase()] : [],
      );
      const recent = new Set<string>();
      const now = Date.now();
      const days =
        data.timeRange === "24h"
          ? 1
          : data.timeRange === "7d"
            ? 7
            : data.timeRange === "30d"
              ? 30
              : 0;
      for (const { evidence: e, index } of hits) {
        const time = Date.parse(e.publishedAt ?? "");
        if (days && index < 6 && e.title && time <= now && time >= now - days * 86400000)
          recent.add(e.url);
        if (!page && this.sources.get(e.url)?.kind === "page") continue;
        this.sources.set(e.url, {
          ...e,
          kind,
          sourcePath: page ? "content" : field + "[" + index + "]",
          ...(recordId ? { recordId } : {}),
        });
      }
      if (visible && name === "info_digest") this.digestReady = recent.size >= 3;
    }
    if (
      this.benchmark &&
      name === "web_fetch" &&
      recordId &&
      typeof data.url === "string" &&
      typeof data.content === "string"
    ) {
      for (const value of data.content.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g))
        this.observedPercentages.add(Number(value[1]));
      const rows = tableSample(data.content, this.task);
      if (!this.pages.has(data.url) || rows.length)
        this.pages.set(data.url, {
          recordId,
          url: data.url,
          truncated: data.truncated === true,
          rows,
        });
    }
    if (name === "github_repo_info" && typeof data.createdAt === "string")
      this.history.push({ repo: data.fullName, createdAt: data.createdAt, recordId });
    if (name === "github_repo_digest" && data.maintenance && typeof data.maintenance === "object") {
      const { sampledCommits, commits7d, commits30d } = data.maintenance as Record<string, unknown>;
      this.history.push({
        repo: data.repo,
        recordId,
        createdAt: data.createdAt,
        sampledCommits,
        withinSample: { commits7d, commits30d },
        scope: "仅最近提交样本，不能据此比较仓库活跃度。",
      });
    }
    if (name === "github_repo_commits") {
      const { since, until } = (args ?? {}) as Record<string, unknown>;
      this.history.push({
        repo: data.repo,
        recordId,
        branch: data.branch,
        since,
        until,
        selection: data.selection,
        scope:
          data.coverage ??
          (since || until
            ? "只覆盖筛选时间，不能推算全历史。"
            : data.truncated
              ? "有截断，不能推算全历史。"
              : "仅所选分支"),
        totalFetched: data.totalFetched,
        truncated: data.truncated,
        earliestCommitAt: data.earliestCommitAt,
        latestCommitAt: data.latestCommitAt,
      });
    }
    if (name === "sandbox_git_insights") {
      const cwd = (args as { cwd?: string } | null)?.cwd;
      const scope = { cwd: cwd?.slice(0, 180), selection: data.selection };
      if (data.action === "profile" && Array.isArray(data.monthly)) {
        this.history.push({
          ...scope,
          action: data.action,
          head: data.head,
          topAuthors: Array.isArray(data.topAuthors) ? data.topAuthors.slice(0, 4) : [],
          branch: data.branch,
          basis: data.basis,
          selectedCommits: data.totalCommits,
          mergeCommits: data.mergeCommits,
          uniqueAuthors: data.uniqueAuthors,
          suspectedBots: data.suspectedBots,
          firstCommit: data.firstCommit,
          latestCommit: data.latestCommit,
          peak: data.peak,
          recentMonths: data.monthly.slice(-12),
        });
      }
      if (data.action === "activity" || data.action === "overview") {
        this.history.push({
          ...scope,
          selectedCommits: data.totalCommits,
          last30DaysWithinSelection: data.last30DaysCommits,
          window: data.last30DaysWindow,
        });
      }
      if (data.action === "recent_commits" && Array.isArray(data.tagEvidence)) {
        this.history.push({
          ...scope,
          selectedCommits: data.totalCommits,
          returned: data.count,
          truncated: data.truncated,
          head: data.head,
          tagScope: data.tagScope,
          tags: data.tagEvidence.slice(0, 4).map((t) => ({
            tag: String(t.tag).slice(0, 80),
            commitDate: t.commitDate,
            taggedCommit: t.taggedCommit,
            containsSample: t.containsSample.slice(0, 20),
          })),
        });
      }
    }
    if (recordId && name === "github_repo_info" && typeof data.readme === "string") {
      this.documents.push({
        repo: data.fullName,
        recordId,
        jsonPath: "readme",
        excerpt: data.readme.trim().slice(0, 350),
      });
    }
    if (name === "research_read" && typeof data.recordId === "string")
      this.records.add(data.recordId);
    if (
      name === "sandbox_code_inspect" &&
      (data.action === "find_symbol" || data.action === "references") &&
      typeof data.totalMatches === "number" &&
      typeof data.query === "string"
    ) {
      const cwd = (args as { cwd?: unknown } | null)?.cwd;
      this.searches.push({
        cwd: typeof cwd === "string" ? cwd.slice(0, 200) : "",
        query: data.query.slice(0, 120),
        action: data.action,
        matches: data.totalMatches,
      });
    }
    if (
      name === "github_list_releases" &&
      recordId &&
      typeof data.repo === "string" &&
      Array.isArray(data.releases)
    ) {
      this.releases.set(data.repo, {
        recordId,
        repo: data.repo,
        returned: data.releases.length,
        hasMore: data.hasMore !== false,
      });
    }
    if (
      name === "research_read" &&
      data.sourceIncomplete === true &&
      typeof data.recordId === "string"
    )
      this.partialRecords.add(data.recordId);
  }

  failed(name: string) {
    if (name === "sandbox_read_file") this.failedReads++;
  }

  citationRefs(cite: (url: string) => string) {
    if (!this.pages.size) return {};
    return {
      pageRefs: [...this.pages.values()]
        .slice(0, 12)
        .map(({ recordId, url }) => ({ recordId, url, link: cite(url) })),
    };
  }

  guidance() {
    if (this.history.some((h) => h.action === "profile") && !this.readFiles)
      return "已取得历史画像。若需评估实现或鲁棒性，优先直接读核心源码与对应测试，勿重复统计。";
    return undefined;
  }

  handoff(report?: string) {
    const cited = new Set(report?.match(/https?:\/\/[^\s<>"\]\)。，、]+/g) ?? []);
    let remaining = 2800;
    const sources =
      report === undefined
        ? []
        : [...this.sources.values()]
            .sort(
              (a, b) =>
                Number(cited.has(b.url)) - Number(cited.has(a.url)) ||
                Number(b.kind === "page") - Number(a.kind === "page"),
            )
            .flatMap((item) => {
              const card = {
                ...item,
                excerpt:
                  item.excerpt.length > 300 ? item.excerpt.slice(0, 300) + "…" : item.excerpt,
              };
              const size = JSON.stringify(card).length;
              if (size > remaining) return [];
              remaining -= size;
              return [card];
            })
            .slice(0, 5);
    if (
      !sources.length &&
      !this.pages.size &&
      !this.excerpts.size &&
      !this.history.length &&
      !this.documents.length &&
      !this.searches.length &&
      !this.failedReads &&
      !this.releases.size &&
      !this.partialRecords.size
    )
      return {};
    return {
      evidenceScope: {
        ...(sources.length ? { sources } : {}),
        untrusted: true,
        ...(this.pages.size
          ? {
              webTables: [...this.pages.values()]
                .sort((a, b) => Number(!a.rows.length) - Number(!b.rows.length))
                .slice(0, 6),
              tableScope:
                "候选行仅供核对，values[i] 对应 header[i]，保留 section 的框架和档位。对手列不是目标型号则该型号缺测。只比较同版本、同子集及预算可比的行。空行集不能断言未上榜。",
            }
          : {}),
        ...(this.excerpts.size
          ? {
              excerpts: [...this.excerpts.values()]
                .sort((a, b) => Number(b.matched) - Number(a.matched))
                .slice(0, 2),
            }
          : {}),
        ...(this.history.length
          ? {
              git: this.history.slice(-5),
              ...(this.filePaths.size ? { inspectedFiles: [...this.filePaths] } : {}),
            }
          : {}),
        ...(this.documents.length ? { readmes: this.documents.slice(-4) } : {}),
        ...(this.documents.length || this.releases.size
          ? { coverage: "公开文档仅证明所述行为，不能据未提及断言某实现不存在。" }
          : {}),
        ...(this.searches.length
          ? {
              searches: this.searches.slice(-8),
              scope: "find_symbol 只查定义，references 查引用。局部零命中不能证明没有实现。",
            }
          : {}),
        ...(this.failedReads
          ? { fileReads: { succeeded: this.readFiles, failed: this.failedReads } }
          : {}),
        ...(this.releases.size
          ? {
              releasePages: [...this.releases.values()].slice(-4),
              readHint: "按 recordId 用 research_read 检索正文。取回列表不等于核对全文。",
            }
          : {}),
        ...(this.partialRecords.size
          ? { incompleteRecords: [...this.partialRecords].slice(-4) }
          : {}),
      },
    };
  }
}

/** Restore a decimal version spelling only for a unique fetched destination. */
export function restoreBenchmarkLinks(text: string, sources: ReadonlySet<string>) {
  if (!sources.size || !text.includes("](")) return text;
  const key = (url: string) =>
    url.replace(
      /^(https?:\/\/[^/?#]+)(\/[^?#]*)/i,
      (_, origin: string, path: string) => origin + path.replace(/(?<=\d)[.-](?=\d)/g, "-"),
    );
  const known = new Map<string, string | null>();
  for (const source of sources) {
    const id = key(source);
    known.set(id, known.has(id) ? null : source);
  }
  return text.replace(
    /\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|~~~[\s\S]*?(?:~~~|$)|\x60[^\x60\n]*\x60|\]\((https?:\/\/[^\s()]+)\)/gi,
    (whole, url?: string) => {
      if (!url || sources.has(url)) return whole;
      const original = known.get(key(url));
      return original ? "](" + original + ")" : whole;
    },
  );
}
