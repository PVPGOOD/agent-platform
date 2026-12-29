import {
  detectSourceListField,
  isDocumentPayload,
  webEvidence,
  type WebEvidenceExcerpt,
} from "@agent-platform/tools";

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

/**
 * Shape-driven & host-sandbox evidence tracker for subagent handoffs.
 * Emits objective coverage signals (fetchedPages, readSourceFiles, failedCalls) and
 * structured provenance without hardcoding extension tool names or business rules.
 */
export class TaskEvidence {
  private readonly task: string;
  readonly records = new Set<string>();
  private readonly excerpts = new Map<string, { path: string; text: string; matched: boolean }>();
  private readonly searches: {
    cwd: string;
    query: string;
    action: "find_symbol" | "references";
    matches: number;
  }[] = [];
  private readonly history: Record<string, unknown>[] = [];
  private readonly repos = new Map<
    string,
    {
      cwd: string;
      remoteUrl?: string;
      branch?: string;
      headSha?: string;
      totalFiles?: number;
      languages?: Record<string, number>;
    }
  >();
  private readonly filePaths = new Set<string>();
  private readFiles = 0;
  private failedReads = 0;
  private fetchedPages = 0;
  private failedCalls = 0;
  private readonly partialRecords = new Set<string>();
  private readonly sources = new Map<
    string,
    WebEvidenceExcerpt & { kind: string; recordId?: string }
  >();

  constructor(task = "") {
    this.task = task.toLowerCase();
  }

  observe(name: string, args: unknown, output: unknown, recordId?: string, _visible = true) {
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

    // Shape-driven source/document provenance (works for any external MCP plugin).
    const singleDoc = isDocumentPayload(data);
    const listField = singleDoc ? undefined : detectSourceListField(data);
    if (singleDoc || listField) {
      if (singleDoc) this.fetchedPages++;
      const kind = singleDoc ? "page" : listField === "items" ? "listSummary" : "searchSummary";
      const focus = (args as { focus?: unknown } | null)?.focus;
      const hits = webEvidence(
        name,
        data,
        typeof focus === "string" ? [focus.trim().toLowerCase()] : [],
      );
      for (const { evidence: e, index } of hits) {
        if (!singleDoc && this.sources.get(e.url)?.kind === "page") continue;
        this.sources.set(e.url, {
          ...e,
          kind,
          sourcePath: singleDoc ? "content" : `${listField}[${index}]`,
          ...(recordId ? { recordId } : {}),
        });
      }
    }

    // Host-owned sandbox & research primitives.
    if (name === "sandbox_git_prepare") {
      const cwd = (args as { cwd?: string } | null)?.cwd?.trim();
      if (cwd && data.prepared === true) {
        const prev = this.repos.get(cwd) ?? { cwd };
        this.repos.set(cwd, {
          ...prev,
          ...(typeof data.remoteUrl === "string" ? { remoteUrl: data.remoteUrl } : {}),
          ...(typeof data.branch === "string" ? { branch: data.branch } : {}),
          ...(typeof data.headSha === "string" ? { headSha: data.headSha.slice(0, 12) } : {}),
        });
      }
      return;
    }
    if (name === "sandbox_repo_topology") {
      const cwd =
        (typeof data.root === "string" && data.root.trim()) ||
        (args as { cwd?: string } | null)?.cwd?.trim();
      if (cwd) {
        const stats =
          data.stats && typeof data.stats === "object"
            ? (data.stats as { totalFiles?: unknown; languages?: unknown })
            : undefined;
        const prev = this.repos.get(cwd) ?? { cwd };
        this.repos.set(cwd, {
          ...prev,
          ...(typeof stats?.totalFiles === "number" ? { totalFiles: stats.totalFiles } : {}),
          ...(stats?.languages && typeof stats.languages === "object"
            ? {
                languages: Object.fromEntries(
                  Object.entries(stats.languages as Record<string, number>).slice(0, 6),
                ),
              }
            : {}),
        });
      }
      return;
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
    if (name === "research_read" && typeof data.recordId === "string") {
      this.records.add(data.recordId);
      if (data.sourceIncomplete === true) this.partialRecords.add(data.recordId);
    }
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
  }

  failed(name: string) {
    this.failedCalls++;
    if (name === "sandbox_read_file") this.failedReads++;
  }

  metrics() {
    return {
      fetchedPages: this.fetchedPages,
      readSourceFiles: this.readFiles,
      failedCalls: this.failedCalls,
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
    const hasMetrics = this.fetchedPages > 0 || this.readFiles > 0 || this.failedCalls > 0;
    if (
      !sources.length &&
      !this.excerpts.size &&
      !this.history.length &&
      !this.repos.size &&
      !this.searches.length &&
      !this.failedReads &&
      !this.partialRecords.size &&
      !hasMetrics
    )
      return {};
    return {
      evidenceScope: {
        ...(hasMetrics ? { metrics: this.metrics() } : {}),
        ...(this.repos.size ? { repos: [...this.repos.values()].slice(0, 4) } : {}),
        ...(sources.length ? { sources } : {}),
        untrusted: true,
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
        ...(this.searches.length
          ? {
              searches: this.searches.slice(-8),
              scope: "find_symbol 只查定义，references 查引用。局部零命中不能证明没有实现。",
            }
          : {}),
        ...(this.failedReads
          ? { fileReads: { succeeded: this.readFiles, failed: this.failedReads } }
          : {}),
        ...(this.partialRecords.size
          ? { incompleteRecords: [...this.partialRecords].slice(-4) }
          : {}),
      },
    };
  }
}
