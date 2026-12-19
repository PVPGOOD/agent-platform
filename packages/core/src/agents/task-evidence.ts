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
  const terms = new Set(task.match(/[a-z][a-z0-9-]{2,}|[\u4e00-\u9fff]{2,6}/g) ?? []);
  const samples: { header: string[]; values: string[]; line: number; relevance: number }[] = [];
  let header: string[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line.includes("|")) {
      header = [];
      continue;
    }
    const row = cells(line);
    if (row.length >= 2 && row.every((c) => /^:?-{2,}:?$/.test(c))) {
      header = cells(lines[i - 1]!);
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
    const key = (header.join(" ") + " " + line).toLowerCase();
    const relevance = [...terms].filter((term) => key.includes(term)).length;
    samples.push({ header, values: row, line: i + 1, relevance });
  }
  return samples
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 3)
    .map(({ header, values, line }) => ({ header, values, line }));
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
  private readFiles = 0;
  private failedReads = 0;
  private readonly releases = new Map<
    string,
    { recordId: string; repo: string; returned: number; hasMore: boolean }
  >();
  private readonly partialRecords = new Set<string>();

  observe(name: string, args: unknown, output: unknown, recordId?: string) {
    if (recordId) this.records.add(recordId);
    if (name === "sandbox_read_file") {
      this.readFiles++;
      if (output && typeof output === "object") {
        const excerpt = documentExcerpt(output as Record<string, unknown>, this.task);
        if (excerpt && (excerpt.matched || !this.excerpts.has(excerpt.path)))
          this.excerpts.set(excerpt.path, excerpt);
      }
      return;
    }
    if (!output || typeof output !== "object") return;
    const data = output as Record<string, unknown>;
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
    if (name === "github_repo_digest" && data.maintenance && typeof data.maintenance === "object") {
      const { sampledCommits, commits7d, commits30d } = data.maintenance as Record<string, unknown>;
      this.history.push({
        repo: data.repo,
        recordId,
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
        totalFetched: data.totalFetched,
        truncated: data.truncated,
        earliestCommitAt: data.earliestCommitAt,
        latestCommitAt: data.latestCommitAt,
      });
    }
    if (name === "sandbox_git_insights") {
      const cwd = (args as { cwd?: string } | null)?.cwd;
      const scope = { cwd: cwd?.slice(0, 180), selection: data.selection };
      if (data.action === "activity" || data.action === "overview") {
        this.history.push({
          ...scope,
          selectedCommits: data.totalCommits,
          last30DaysWithinSelection: data.last30DaysCommits,
          window: data.last30DaysWindow,
        });
      }
      if (
        data.action === "recent_commits" &&
        Array.isArray(data.tagEvidence) &&
        data.tagEvidence.length
      ) {
        this.history.push({
          ...scope,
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

  handoff() {
    if (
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
        untrusted: true,
        ...(this.pages.size
          ? {
              webTables: [...this.pages.values()]
                .sort((a, b) => Number(!a.rows.length) - Number(!b.rows.length))
                .slice(0, 6),
              tableScope:
                "仅为抓取片段中的候选行，按表头与型号核对。空行集不能断言未上榜。缺口用 recordId 回查正文。",
            }
          : {}),
        ...(this.excerpts.size
          ? {
              excerpts: [...this.excerpts.values()]
                .sort((a, b) => Number(b.matched) - Number(a.matched))
                .slice(0, 2),
            }
          : {}),
        ...(this.history.length ? { git: this.history.slice(-5) } : {}),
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
