/** Validate actual score cells, not merely numbers found somewhere on the same page. */
type Page = { content: string };
const names = [/astra/i, /neon/i];
const metric =
  /terminal[‑– -]?bench(?:[‑– -]?science)?|frontiercode(?:[‑– -]?aa)?|code migration|swe[‑– -]?bench(?:[‑– -]?(?:verified|pro|lite))?|livecodebench|cursorbench|automationbench/i;
const normalize = (s: string) =>
  s
    .toLowerCase()
    .replace(/[‑– -]/g, "")
    .replace(/v(?=\d+\.)/g, "");
const percent = /(\d+(?:\.\d+)?)\s*[%％]/g;
const cells = (s: string) =>
  s
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((s) => s.trim());
const divider = (row: string[]) => row.length >= 2 && row.every((c) => /^:?-+:?$/.test(c));
function supports(pages: readonly Page[], model: RegExp, task: string, value: number) {
  const label = normalize(task);
  for (const { content } of pages) {
    let header: string[] = [];
    const lines = content.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      const row = cells(line);
      if (divider(row)) {
        header = cells(lines[i - 1] ?? "");
        continue;
      }
      if (row.length < 2) header = [];
      for (const [j, cell] of row.entries()) {
        if (!Array.from(cell.matchAll(percent), (m) => Number(m[1])).includes(value)) continue;
        const column = header[j] ?? "";
        // A model in the column title takes precedence over other names on the page.
        const owner = names.some((n) => n.test(column)) ? column : row[0]!;
        const taskText = [row[0], column, cell].join(" ");
        if (!normalize(taskText).includes(label)) continue;
        if (
          model.test(owner) ||
          (!names.some((n) => n.test(owner)) &&
            model.test(content) &&
            names.filter((n) => n.test(content)).length === 1)
        )
          return true;
      }
    }
  }
  return false;
}

export function checkBenchmarkTables(prose: string, pages: readonly Page[], format?: string) {
  const failures = new Set<string>();
  const lines = prose.split(/\r?\n/);
  let hasTable = false,
    hasComparison = false,
    hasBenchmark = false;
  for (let i = 1; i < lines.length; i++) {
    const separator = cells(lines[i]!);
    if (!divider(separator)) continue;
    const header = cells(lines[i - 1]!);
    if (header.length !== separator.length) continue;
    hasTable = true;
    if (header.some((c) => /\d\s*[%％]/.test(c))) failures.add("表头误用了成绩行");
    const indices = names.map((n) => header.findIndex((c) => n.test(c)));
    if (indices.includes(-1) || indices[0] === indices[1]) continue;
    const tiers = new Set(
      header.flatMap(
        (c) => c.match(/\b(?:low|medium|high|xhigh|max)\b/gi)?.map((t) => t.toLowerCase()) ?? [],
      ),
    );
    const caption = lines.slice(Math.max(0, i - 4), i - 1).join(" ");
    if (
      tiers.size > 1 &&
      /同口径|同档|同预算|相同配置/.test(caption) &&
      !/(?:非|不|并非|不能视为)同|不可比|不等价/.test(caption)
    )
      failures.add("将不同推理档位标成同口径");
    for (let j = i + 1; j < lines.length && lines[j]!.includes("|"); j++) {
      const row = cells(lines[j]!);
      if (row.length !== header.length) {
        failures.add("表格数据列数与表头不符");
        continue;
      }
      if (indices.some((k) => !row[k])) failures.add("缺失成绩须明确标注");
      if (!row[0] || !indices.some((k) => /\d/.test(row[k]!))) continue;
      hasComparison = true;
      const name = row[0].match(metric)?.[0];
      if (!name) continue;
      hasBenchmark = true;
      const version = row[0]
        .slice(row[0].indexOf(name) + name.length)
        .match(/^\s*(?:v)?(\d+\.\d+)/i)?.[1];
      const task = name + (version ?? "");
      for (const [k, index] of indices.entries()) {
        const cell = row[index]!;
        // A unit in the metric column applies to both bare score cells.
        const scored =
          /[%％]/.test(row[0]) && /^(?:\*\*)?\d+(?:\.\d+)?(?:\*\*)?$/.test(cell)
            ? cell.replaceAll("*", "") + "%"
            : cell;
        for (const match of scored.matchAll(percent)) {
          if (!supports(pages, names[k]!, task, Number(match[1])))
            failures.add(
              "原页未匹配型号、基准与成绩 " + header[index] + " / " + task + " / " + match[0],
            );
        }
      }
    }
  }
  if (format === "plain_im" && hasTable) failures.add("纯文本端存在未渲染表格");
  if (format === "markdown") {
    if (!hasComparison) failures.add("缺少双方各占一列的横向对比表");
    if (lines.some((l) => metric.test(l) && /\d\s*[%％]/.test(l)) && !hasBenchmark)
      failures.add("编程成绩未进入双方对照表");
  }
  return [...failures];
}
