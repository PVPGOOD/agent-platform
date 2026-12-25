import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import ElkCtorModule, { type ElkExtendedEdge, type ElkNode } from "elkjs/lib/elk.bundled.js";

export type DiagramNodeRole = "entry" | "hub" | "module" | "shared" | "default";
export type DiagramSymbolKind =
  | "fn"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "const"
  | "module"
  | "file";
export type DiagramLayout = "auto" | "tree" | "architecture";

export interface DiagramNodeInput {
  id: string;
  label: string;
  kind?: DiagramSymbolKind | undefined;
  signature?: string | undefined;
  sublabel?: string | undefined;
  location?: string | undefined;
  code?: string | undefined;
  tag?: string | undefined;
  role?: DiagramNodeRole | undefined;
}

export interface DiagramEdgeInput {
  from: string;
  to: string;
  label?: string | undefined;
}

export interface DiagramGroupInput {
  id: string;
  label: string;
  sublabel?: string | undefined;
  direction?: "LR" | "TB" | undefined;
  nodeIds: string[];
}

export interface RenderDiagramInput {
  title: string;
  subtitle?: string | undefined;
  direction?: "LR" | "TB" | undefined;
  theme?: "dark" | "light" | undefined;
  layout?: DiagramLayout | undefined;
  groups?: DiagramGroupInput[] | undefined;
  nodes: DiagramNodeInput[];
  edges: DiagramEdgeInput[];
}

export interface RenderDiagramResult {
  width: number;
  height: number;
  bytes: number;
  nodeCount: number;
  edgeCount: number;
  layerCount: number;
}

interface Palette {
  canvas: string;
  sheet: string;
  groupBg: string;
  card: string;
  border: string;
  divider: string;
  text: string;
  textSecondary: string;
  textMuted: string;
  accentBg: string;
  accentBorder: string;
  accentText: string;
  pillBg: string;
  pillText: string;
  codeBg: string;
  edge: string;
  treeLine: string;
}

// Exact tokens from frontends/console/src/styles/tokens.css
const PALETTES: Record<"dark" | "light", Palette> = {
  dark: {
    canvas: "#0d0d0f",
    sheet: "#131316",
    groupBg: "#19191d",
    card: "#212126",
    border: "#2a2a30",
    divider: "#212126",
    text: "#e8e8ed",
    textSecondary: "#b8b8c2",
    textMuted: "#8e8e98",
    accentBg: "#16273f",
    accentBorder: "#2f6fd0",
    accentText: "#8ab4f8",
    pillBg: "#212126",
    pillText: "#b8b8c2",
    codeBg: "#0d0d0f",
    edge: "#5c5c66",
    treeLine: "#33333a",
  },
  light: {
    canvas: "#f4f3f0",
    sheet: "#ffffff",
    groupBg: "#fafaf8",
    card: "#ffffff",
    border: "#e2dfda",
    divider: "#edebe7",
    text: "#302e29",
    textSecondary: "#5b574f",
    textMuted: "#8c8980",
    accentBg: "#eaf1fd",
    accentBorder: "#8ab4f8",
    accentText: "#2f6fd0",
    pillBg: "#edebe7",
    pillText: "#5b574f",
    codeBg: "#fafaf8",
    edge: "#9c988f",
    treeLine: "#e2dfda",
  },
};

const SANS_FONT =
  "Inter Variable, Inter, Microsoft YaHei UI, Microsoft YaHei, PingFang SC, Noto Sans CJK SC, sans-serif";
const MONO_FONT = "Cascadia Code, SFMono-Regular, Consolas, monospace";

const ElkCtor = (
  (ElkCtorModule as unknown as { default?: new () => { layout(g: ElkNode): Promise<ElkNode> } })
    .default ?? ElkCtorModule
) as new () => { layout(g: ElkNode): Promise<ElkNode> };
const elk = new ElkCtor();

let wasmReady: Promise<void> | null = null;
async function ensureResvgWasm(): Promise<void> {
  if (!wasmReady) {
    wasmReady = (async () => {
      const require = createRequire(import.meta.url);
      const wasmPath = require.resolve("@resvg/resvg-wasm/index_bg.wasm");
      const wasmBytes = await fs.readFile(wasmPath);
      await initWasm(wasmBytes);
    })();
  }
  await wasmReady;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Fast CJK-aware text width estimate (no native canvas dependency required).
function estimateTextWidth(text: string, fontSize: number, mono = false): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6)
    ) {
      units += 1.05;
    } else if (mono) {
      units += 0.62;
    } else if ("ilj.,:;|!'` ".includes(ch)) {
      units += 0.3;
    } else if ("MWwm@%".includes(ch)) {
      units += 0.85;
    } else {
      units += 0.56;
    }
  }
  return units * fontSize;
}

function truncateText(text: string, maxWidth: number, fontSize: number, mono = false): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (estimateTextWidth(clean, fontSize, mono) <= maxWidth) return clean;
  let out = clean;
  while (out.length > 2 && estimateTextWidth(`${out}…`, fontSize, mono) > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function splitLocation(loc?: string): { file: string; line: string } {
  if (!loc) return { file: "", line: "" };
  const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(loc.trim());
  const full = m?.[1] ?? loc.trim();
  return { file: full.split("/").pop() || full, line: m?.[2] ? `:${m[2]}` : "" };
}

function roundedPolylinePath(pts: { x: number; y: number }[], radius = 12): string {
  if (pts.length < 2) return "";
  const cmds: string[] = [`M ${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1]!;
    const cur = pts[i]!;
    const next = pts[i + 1]!;
    const d1x = cur.x - prev.x;
    const d1y = cur.y - prev.y;
    const d2x = next.x - cur.x;
    const d2y = next.y - cur.y;
    const len1 = Math.hypot(d1x, d1y);
    const len2 = Math.hypot(d2x, d2y);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (len1 < 0.01 || len2 < 0.01 || r < 0.5) {
      cmds.push(`L ${cur.x.toFixed(1)} ${cur.y.toFixed(1)}`);
      continue;
    }
    const p1x = cur.x - (d1x / len1) * r;
    const p1y = cur.y - (d1y / len1) * r;
    const p2x = cur.x + (d2x / len2) * r;
    const p2y = cur.y + (d2y / len2) * r;
    cmds.push(
      `L ${p1x.toFixed(1)} ${p1y.toFixed(1)} Q ${cur.x.toFixed(1)} ${cur.y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`,
    );
  }
  const last = pts[pts.length - 1]!;
  cmds.push(`L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`);
  return cmds.join(" ");
}

function arrowHeadPolygon(
  from: { x: number; y: number },
  to: { x: number; y: number },
  color: string,
): string {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const len = 7;
  const x1 = to.x - len * Math.cos(angle - Math.PI / 6);
  const y1 = to.y - len * Math.sin(angle - Math.PI / 6);
  const x2 = to.x - len * Math.cos(angle + Math.PI / 6);
  const y2 = to.y - len * Math.sin(angle + Math.PI / 6);
  return `<polygon points="${to.x.toFixed(1)},${to.y.toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}" fill="${color}"/>`;
}

function svgRect(
  x: number,
  y: number,
  w: number,
  h: number,
  rx: number,
  fill: string,
  stroke?: string,
  strokeWidth = 1,
): string {
  const rad = Math.min(rx, w / 2, h / 2);
  const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="${strokeWidth}"` : "";
  return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="${rad.toFixed(1)}" fill="${fill}"${strokeAttr}/>`;
}

function svgText(
  x: number,
  y: number,
  content: string,
  opts: {
    fill: string;
    size: number;
    weight?: number;
    mono?: boolean;
    baseline?: "top" | "middle";
  },
): string {
  const family = opts.mono ? MONO_FONT : SANS_FONT;
  const weight = opts.weight ?? 400;
  const vy = opts.baseline === "middle" ? y + opts.size * 0.35 : y + opts.size;
  return `<text x="${x.toFixed(1)}" y="${vy.toFixed(1)}" fill="${opts.fill}" font-family="${escapeXml(family)}" font-size="${opts.size}" font-weight="${weight}">${escapeXml(content)}</text>`;
}

function buildCompactTreeRows(nodes: DiagramNodeInput[]) {
  interface Folder {
    name: string;
    children: Map<string, Folder>;
    items: DiagramNodeInput[];
  }
  const root: Folder = { name: "", children: new Map(), items: [] };
  for (const node of nodes) {
    const loc = (node.location ?? node.label).trim();
    const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(loc);
    const parts = (m?.[1] ?? loc)
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean);
    let cur = root;
    for (const seg of parts.slice(0, -1)) {
      let next = cur.children.get(seg);
      if (!next) {
        next = { name: seg, children: new Map(), items: [] };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    cur.items.push(node);
  }
  const collapse = (f: Folder): Folder => {
    const next = new Map<string, Folder>();
    for (const ch of f.children.values()) {
      let cur = collapse(ch);
      let name = cur.name;
      while (cur.children.size === 1 && cur.items.length === 0) {
        const only = [...cur.children.values()][0]!;
        name = `${name}/${only.name}`;
        cur = only;
      }
      cur.name = name;
      next.set(name, cur);
    }
    return { ...f, children: next };
  };
  const rows: {
    kind: "folder" | "item";
    depth: number;
    name: string;
    line: string;
    isHub: boolean;
  }[] = [];
  const emit = (f: Folder, depth: number) => {
    if (f.name) rows.push({ kind: "folder", depth, name: f.name, line: "", isHub: false });
    const nd = f.name ? depth + 1 : depth;
    const byFile = new Map<string, { lines: string[]; isHub: boolean }>();
    for (const item of f.items) {
      const { file, line } = splitLocation(item.location ?? item.label);
      const entry = byFile.get(file) ?? { lines: [], isHub: false };
      if (line && !entry.lines.includes(line)) entry.lines.push(line);
      if (item.role === "hub") entry.isHub = true;
      byFile.set(file, entry);
    }
    for (const [file, info] of byFile.entries()) {
      const lineLabel = info.lines
        .sort((a, b) => (parseInt(a.slice(1), 10) || 0) - (parseInt(b.slice(1), 10) || 0))
        .join(", ");
      rows.push({ kind: "item", depth: nd, name: file, line: lineLabel, isHub: info.isHub });
    }
    for (const ch of f.children.values()) emit(ch, nd);
  };
  emit(collapse(root), 0);
  return rows;
}

export async function renderDiagramPngBuffer(input: RenderDiagramInput): Promise<{
  buffer: Buffer;
  meta: RenderDiagramResult;
}> {
  const theme = input.theme ?? "light";
  const p = PALETTES[theme];
  const scale = 2;
  const nodeMap = new Map(input.nodes.map((n) => [n.id, n]));
  const edges = input.edges.filter((e) => nodeMap.has(e.from) && nodeMap.has(e.to) && e.from !== e.to);
  const inDeg = new Map<string, number>();
  const outDeg = new Map<string, number>();
  for (const e of edges) {
    outDeg.set(e.from, (outDeg.get(e.from) ?? 0) + 1);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }
  const topFanIn = [...inDeg.entries()].sort((a, b) => b[1] - a[1])[0];
  const topFanOut = [...outDeg.entries()].sort((a, b) => b[1] - a[1])[0];
  const isolatedCount = input.nodes.filter(
    (n) => !(inDeg.get(n.id) ?? 0) && !(outDeg.get(n.id) ?? 0),
  ).length;
  const groups = input.groups ?? [];
  const direction = input.direction === "LR" ? "RIGHT" : "DOWN";
  const resolvedLayout = input.layout ?? "auto";
  const showTree = resolvedLayout === "tree" || (resolvedLayout === "auto" && !groups.length);
  const focalNode = input.nodes.find((n) => n.role === "hub") ?? input.nodes[0];

  const measureNode = (n: DiagramNodeInput) => {
    const titleW = estimateTextWidth(n.kind ? `${n.kind} ${n.label}` : n.label, 13, true) + 52;
    const sigW = n.signature ? estimateTextWidth(n.signature, 11, true) : 0;
    const loc = splitLocation(n.location);
    const metaText = [loc.file ? `${loc.file}${loc.line}` : "", n.tag ?? ""]
      .filter(Boolean)
      .join(" · ");
    const subText = n.sublabel ?? "";
    const metaW = Math.max(
      estimateTextWidth(metaText, 11, true),
      estimateTextWidth(subText, 11.5, false),
    );
    const w = Math.max(200, Math.min(340, Math.ceil(Math.max(titleW, sigW, metaW) + 32)));
    const h = 34 + (n.signature ? 18 : 0) + (metaText ? 17 : 0) + (subText ? 17 : 0) + 12;
    return { w, h: Math.max(60, h) };
  };

  const groupedNodeIds = new Set<string>();
  const elkChildren: ElkNode[] = [];
  const groupMeta = new Map<string, DiagramGroupInput>();

  for (const g of groups) {
    const members = g.nodeIds
      .map((id) => nodeMap.get(id))
      .filter((n): n is DiagramNodeInput => Boolean(n));
    if (!members.length) continue;
    groupMeta.set(g.id, g);
    members.forEach((m) => groupedNodeIds.add(m.id));
    elkChildren.push({
      id: `grp:${g.id}`,
      layoutOptions: {
        "elk.padding": "[top=48,left=20,bottom=20,right=20]",
        "elk.spacing.nodeNode": "28",
        "elk.layered.spacing.nodeNodeBetweenLayers": "48",
        "elk.direction": g.direction === "LR" ? "RIGHT" : g.direction === "TB" ? "DOWN" : direction,
      },
      children: members.map((m) => {
        const s = measureNode(m);
        return { id: m.id, width: s.w, height: s.h };
      }),
    });
  }

  for (const n of input.nodes) {
    if (groupedNodeIds.has(n.id)) continue;
    const s = measureNode(n);
    elkChildren.push({ id: n.id, width: s.w, height: s.h });
  }

  const elkEdges: ElkExtendedEdge[] = edges.map((e, i) => {
    const labelW = e.label ? Math.ceil(estimateTextWidth(e.label, 10.5, false) + 12) : 0;
    return {
      id: `e:${i}`,
      sources: [e.from],
      targets: [e.to],
      ...(e.label ? { labels: [{ text: e.label, width: labelW, height: 18 }] } : {}),
    };
  });

  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.layered.mergeEdges": "false",
      "elk.spacing.nodeNode": "42",
      "elk.spacing.edgeEdge": "16",
      "elk.spacing.edgeNode": "24",
      "elk.layered.spacing.nodeNodeBetweenLayers": "68",
      "elk.layered.spacing.edgeNodeBetweenLayers": "28",
      "elk.padding": "[top=28,left=28,bottom=28,right=28]",
    },
    children: elkChildren,
    edges: elkEdges,
  };

  const laid = await elk.layout(graph);

  const absPos = new Map<string, { x: number; y: number; w: number; h: number }>();
  const collect = (node: ElkNode, ox: number, oy: number) => {
    const x = ox + (node.x ?? 0);
    const y = oy + (node.y ?? 0);
    if (node.id !== "root") {
      absPos.set(node.id, { x, y, w: node.width ?? 0, h: node.height ?? 0 });
    }
    for (const ch of node.children ?? []) collect(ch, x, y);
  };
  collect(laid, 0, 0);

  const graphW = Math.ceil(laid.width ?? 640);
  const graphH = Math.ceil(laid.height ?? 420);

  const outerPad = 28;
  const headerH = input.subtitle ? 88 : 66;
  const footerH = 42;
  const treeW = showTree ? 340 : 0;
  const treeRows = showTree ? buildCompactTreeRows(input.nodes) : [];
  const focalLines =
    showTree && focalNode?.code ? focalNode.code.trim().split(/\r?\n/).slice(0, 5) : [];
  const codeCardH = focalLines.length > 0 ? 44 + focalLines.length * 21 + 22 : 0;

  const sheetW = Math.max(960, treeW + Math.max(640, graphW) + 56);
  const contentGraphX = outerPad + treeW + Math.max(28, (sheetW - treeW - graphW) / 2);
  const contentGraphY = outerPad + headerH + 24;
  const treeH = showTree ? 48 + treeRows.length * 32 + 24 : 0;
  const rightH = graphH + (codeCardH ? codeCardH + 24 : 0) + 48;
  const bodyH = Math.max(treeH, rightH, 360);
  const sheetH = headerH + bodyH + footerH;
  const width = sheetW + outerPad * 2;
  const height = sheetH + outerPad * 2;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${p.canvas}"/>`,
    svgRect(outerPad, outerPad, sheetW, sheetH, 24, p.sheet, p.border, 1),
    svgText(outerPad + 28, outerPad + 22, input.title, {
      fill: p.text,
      size: 22,
      weight: 700,
    }),
  ];

  if (input.subtitle) {
    parts.push(
      svgText(outerPad + 28, outerPad + 54, truncateText(input.subtitle, sheetW - 280, 13, true), {
        fill: p.textMuted,
        size: 13,
        mono: true,
      }),
    );
  }

  const stats = `${groups.length ? `${groups.length} 分组 · ` : ""}${input.nodes.length} 节点 · ${edges.length} 调用`;
  const sw = estimateTextWidth(stats, 12, false) + 20;
  parts.push(svgRect(outerPad + sheetW - 28 - sw, outerPad + 24, sw, 26, 13, p.pillBg));
  parts.push(
    svgText(outerPad + sheetW - 28 - sw + 10, outerPad + 37, stats, {
      fill: p.pillText,
      size: 12,
      weight: 500,
      baseline: "middle",
    }),
  );

  const bodyY = outerPad + headerH;
  parts.push(
    `<line x1="${outerPad}" y1="${bodyY}" x2="${outerPad + sheetW}" y2="${bodyY}" stroke="${p.divider}" stroke-width="1"/>`,
  );
  if (showTree) {
    parts.push(
      `<line x1="${outerPad + treeW}" y1="${bodyY}" x2="${outerPad + treeW}" y2="${bodyY + bodyH}" stroke="${p.divider}" stroke-width="1"/>`,
    );
    parts.push(
      svgText(outerPad + 24, bodyY + 24, "项目目录与锚点", {
        fill: p.textMuted,
        size: 11.5,
        weight: 600,
        baseline: "middle",
      }),
    );
    let ty = bodyY + 46;
    for (const row of treeRows) {
      const ix = outerPad + 20 + row.depth * 18;
      const my = ty + 16;
      if (row.isHub) {
        parts.push(svgRect(outerPad + 14, ty + 2, treeW - 28, 28, 7, p.accentBg, p.accentBorder, 0.9));
      }
      for (let d = 0; d < row.depth; d++) {
        const gx = outerPad + 26 + d * 18;
        parts.push(
          `<line x1="${gx}" y1="${ty}" x2="${gx}" y2="${ty + 32}" stroke="${p.treeLine}" stroke-width="1"/>`,
        );
      }
      const rowLabel = row.kind === "folder" ? `▸ ${row.name}` : row.name;
      parts.push(
        svgText(ix, my, truncateText(rowLabel, treeW - 108 - (ix - outerPad), 12, true), {
          fill: row.isHub ? p.accentText : row.kind === "folder" ? p.textSecondary : p.text,
          size: 12,
          weight: row.isHub ? 600 : 400,
          mono: true,
          baseline: "middle",
        }),
      );
      if (row.line) {
        const lw = estimateTextWidth(row.line, 11, true);
        parts.push(
          svgText(outerPad + treeW - 22 - lw, my, row.line, {
            fill: row.isHub ? p.accentText : p.textMuted,
            size: 11,
            mono: true,
            baseline: "middle",
          }),
        );
      }
      ty += 32;
    }
  }

  for (const [gid, g] of groupMeta.entries()) {
    const box = absPos.get(`grp:${gid}`);
    if (!box) continue;
    const gx = contentGraphX + box.x;
    const gy = contentGraphY + box.y;
    parts.push(svgRect(gx, gy, box.w, box.h, 20, p.groupBg, p.border, 1));
    parts.push(
      svgText(gx + 18, gy + 24, g.label.toUpperCase(), {
        fill: p.accentText,
        size: 12,
        weight: 700,
        baseline: "middle",
      }),
    );
    if (g.sublabel) {
      const slw = estimateTextWidth(g.sublabel, 11, true);
      parts.push(
        svgText(gx + box.w - 18 - slw, gy + 24, g.sublabel, {
          fill: p.textMuted,
          size: 11,
          mono: true,
          baseline: "middle",
        }),
      );
    }
  }

  for (const e of laid.edges ?? []) {
    const container = (e as unknown as { container?: string }).container;
    const offset = container && container !== "root" ? absPos.get(container) : undefined;
    const ox = contentGraphX + (offset?.x ?? 0);
    const oy = contentGraphY + (offset?.y ?? 0);
    for (const sec of e.sections ?? []) {
      const pts = [
        { x: ox + sec.startPoint.x, y: oy + sec.startPoint.y },
        ...(sec.bendPoints ?? []).map((bp: { x: number; y: number }) => ({
          x: ox + bp.x,
          y: oy + bp.y,
        })),
        { x: ox + sec.endPoint.x, y: oy + sec.endPoint.y },
      ];
      parts.push(
        `<path d="${roundedPolylinePath(pts, 12)}" fill="none" stroke="${p.edge}" stroke-width="1.35"/>`,
      );
      if (pts.length >= 2) {
        parts.push(arrowHeadPolygon(pts[pts.length - 2]!, pts[pts.length - 1]!, p.edge));
      }
    }
    for (const lbl of e.labels ?? []) {
      if (lbl.x === undefined || lbl.y === undefined || !lbl.text) continue;
      const lx = ox + lbl.x;
      const ly = oy + lbl.y;
      const lw = lbl.width ?? 48;
      const lh = lbl.height ?? 18;
      parts.push(svgRect(lx, ly, lw, lh, 5, p.sheet));
      parts.push(
        svgText(lx + 6, ly + lh / 2, lbl.text, {
          fill: p.textMuted,
          size: 10.5,
          weight: 500,
          baseline: "middle",
        }),
      );
    }
  }

  for (const n of input.nodes) {
    const box = absPos.get(n.id);
    if (!box) continue;
    const nx = contentGraphX + box.x;
    const ny = contentGraphY + box.y;
    const isHub = n.role === "hub";
    parts.push(
      svgRect(
        nx,
        ny,
        box.w,
        box.h,
        14,
        isHub ? p.accentBg : p.card,
        isHub ? p.accentBorder : p.border,
        isHub ? 1.25 : 1,
      ),
    );
    let ty = ny + 12;
    const degIn = inDeg.get(n.id) ?? 0;
    const degOut = outDeg.get(n.id) ?? 0;
    const degText = degIn > 0 || degOut > 0 ? `↓${degIn} ↑${degOut}` : "";
    let degReserve = 0;
    if (degText) {
      degReserve = Math.ceil(estimateTextWidth(degText, 10, true) + 12);
      parts.push(
        svgRect(
          nx + box.w - 10 - degReserve,
          ny + 10,
          degReserve,
          17,
          8.5,
          isHub ? p.sheet : p.pillBg,
        ),
      );
      parts.push(
        svgText(nx + box.w - 10 - degReserve + 6, ny + 18.5, degText, {
          fill: isHub ? p.accentText : p.textMuted,
          size: 10,
          weight: 500,
          mono: true,
          baseline: "middle",
        }),
      );
    }
    parts.push(
      svgText(
        nx + 14,
        ty,
        truncateText(n.kind ? `${n.kind} ${n.label}` : n.label, box.w - 30 - degReserve, 13, true),
        {
          fill: isHub ? p.accentText : p.text,
          size: 13,
          weight: 600,
          mono: true,
        },
      ),
    );
    ty += 20;
    if (n.signature) {
      parts.push(
        svgText(nx + 14, ty, truncateText(n.signature, box.w - 28, 11, true), {
          fill: p.textSecondary,
          size: 11,
          mono: true,
        }),
      );
      ty += 18;
    }
    const loc = splitLocation(n.location);
    const meta = [loc.file ? `${loc.file}${loc.line}` : "", n.tag ?? ""].filter(Boolean).join(" · ");
    if (meta) {
      parts.push(
        svgText(nx + 14, ty, truncateText(meta, box.w - 28, 11, true), {
          fill: isHub ? p.textSecondary : p.textMuted,
          size: 11,
          mono: true,
        }),
      );
      ty += 17;
    }
    if (n.sublabel) {
      parts.push(
        svgText(nx + 14, ty, truncateText(n.sublabel, box.w - 28, 11.5, false), {
          fill: p.textSecondary,
          size: 11.5,
        }),
      );
    }
  }

  if (showTree && focalNode && focalLines.length > 0) {
    const cx = outerPad + treeW + 28;
    const cy = contentGraphY + graphH + 20;
    const cw = sheetW - treeW - 56;
    parts.push(svgRect(cx, cy, cw, codeCardH, 16, p.card, p.border, 1));
    const fh = `${focalNode.kind ? `${focalNode.kind} ` : ""}${focalNode.label}${focalNode.signature ? `  ${focalNode.signature}` : ""}`;
    parts.push(
      svgText(cx + 18, cy + 22, truncateText(fh, cw - 240, 13, true), {
        fill: p.accentText,
        size: 13,
        weight: 600,
        mono: true,
        baseline: "middle",
      }),
    );
    if (focalNode.location) {
      const lw = estimateTextWidth(focalNode.location, 11.5, true);
      parts.push(
        svgText(cx + cw - 18 - lw, cy + 22, focalNode.location, {
          fill: p.textMuted,
          size: 11.5,
          mono: true,
          baseline: "middle",
        }),
      );
    }
    parts.push(svgRect(cx + 14, cy + 40, cw - 28, 14 + focalLines.length * 21, 8, p.codeBg));
    focalLines.forEach((line, i) => {
      parts.push(
        svgText(cx + 28, cy + 48 + i * 21, truncateText(line, cw - 56, 12.5, true), {
          fill: p.textSecondary,
          size: 12.5,
          mono: true,
        }),
      );
    });
  }

  const footerY = outerPad + sheetH - footerH;
  parts.push(
    `<line x1="${outerPad}" y1="${footerY}" x2="${outerPad + sheetW}" y2="${footerY}" stroke="${p.divider}" stroke-width="1"/>`,
  );
  const hubSummary = [
    topFanIn ? `最高扇入: ${nodeMap.get(topFanIn[0])?.label ?? topFanIn[0]} (↓${topFanIn[1]})` : "",
    topFanOut
      ? `最高扇出: ${nodeMap.get(topFanOut[0])?.label ?? topFanOut[0]} (↑${topFanOut[1]})`
      : "",
    `孤立节点: ${isolatedCount}`,
    "ELK.js + resvg-wasm",
  ]
    .filter(Boolean)
    .join(" · ");
  parts.push(
    svgText(outerPad + 28, footerY + footerH / 2, hubSummary, {
      fill: p.textMuted,
      size: 11.5,
      baseline: "middle",
    }),
  );
  parts.push("</svg>");

  await ensureResvgWasm();
  const resvg = new Resvg(parts.join("\n"), {
    fitTo: { mode: "zoom", value: scale },
    font: { loadSystemFonts: true, defaultFontFamily: "sans-serif" },
  });
  const pngData = resvg.render();
  const buffer = Buffer.from(pngData.asPng());
  return {
    buffer,
    meta: {
      width,
      height,
      bytes: buffer.byteLength,
      nodeCount: input.nodes.length,
      edgeCount: edges.length,
      layerCount: groups.length || 1,
    },
  };
}

export async function renderDiagramToFile(
  input: RenderDiagramInput,
  outputFilePath: string,
): Promise<RenderDiagramResult & { path: string }> {
  const { buffer, meta } = await renderDiagramPngBuffer(input);
  await fs.mkdir(path.dirname(outputFilePath), { recursive: true });
  await fs.writeFile(outputFilePath, buffer);
  return { ...meta, path: outputFilePath };
}
