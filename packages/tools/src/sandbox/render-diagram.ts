import fs from "node:fs/promises";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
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
  // Exact tokens from frontends/console/src/styles/tokens.css
  dark: {
    canvas: "#0d0d0f", // --ink-950
    sheet: "#131316", // --ink-900
    groupBg: "#19191d", // --ink-850
    card: "#212126", // --ink-800
    border: "#2a2a30", // --ink-750
    divider: "#212126", // --ink-800
    text: "#e8e8ed", // --ink-50
    textSecondary: "#b8b8c2", // --ink-300
    textMuted: "#8e8e98", // --ink-400
    accentBg: "#16273f", // --blue-d-50
    accentBorder: "#2f6fd0",
    accentText: "#8ab4f8", // --blue-d-300
    pillBg: "#212126", // --ink-800
    pillText: "#b8b8c2", // --ink-300
    codeBg: "#0d0d0f", // --ink-950
    edge: "#5c5c66", // --ink-450
    treeLine: "#33333a", // --ink-700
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
  '"Inter Variable", "Inter", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", sans-serif';
const MONO_FONT = '"Cascadia Code", "SFMono-Regular", Consolas, monospace';

type Ctx = ReturnType<ReturnType<typeof createCanvas>["getContext"]>;
const ElkCtor = ((ElkCtorModule as unknown as { default?: new () => { layout(g: ElkNode): Promise<ElkNode> } }).default ??
  ElkCtorModule) as new () => { layout(g: ElkNode): Promise<ElkNode> };
const elk = new ElkCtor();

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function truncate(ctx: Ctx, text: string, maxWidth: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (ctx.measureText(clean).width <= maxWidth) return clean;
  let out = clean;
  while (out.length > 2 && ctx.measureText(out + "…").width > maxWidth) out = out.slice(0, -1);
  return out + "…";
}

function splitLocation(loc?: string): { file: string; line: string } {
  if (!loc) return { file: "", line: "" };
  const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(loc.trim());
  const full = m?.[1] ?? loc.trim();
  return { file: full.split("/").pop() || full, line: m?.[2] ? `:${m[2]}` : "" };
}

function drawRoundedPolyline(ctx: Ctx, pts: { x: number; y: number }[], radius = 8) {
  if (pts.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (let i = 1; i < pts.length - 1; i++) {
    ctx.arcTo(pts[i]!.x, pts[i]!.y, pts[i + 1]!.x, pts[i + 1]!.y, radius);
  }
  const last = pts[pts.length - 1]!;
  ctx.lineTo(last.x, last.y);
  ctx.stroke();
}

function drawArrowHead(ctx: Ctx, from: { x: number; y: number }, to: { x: number; y: number }, color: string) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const len = 7;
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(to.x - len * Math.cos(angle - Math.PI / 6), to.y - len * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(to.x - len * Math.cos(angle + Math.PI / 6), to.y - len * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fill();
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
    const parts = (m?.[1] ?? loc).replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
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
  const rows: { kind: "folder" | "item"; depth: number; name: string; line: string; isHub: boolean }[] = [];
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
  const isolatedCount = input.nodes.filter((n) => !(inDeg.get(n.id) ?? 0) && !(outDeg.get(n.id) ?? 0)).length;
  const groups = input.groups ?? [];
  const direction = input.direction === "LR" ? "RIGHT" : "DOWN";
  const resolvedLayout = input.layout ?? "auto";
  const showTree = resolvedLayout === "tree" || (resolvedLayout === "auto" && !groups.length);
  const focalNode = input.nodes.find((n) => n.role === "hub") ?? input.nodes[0];

  // Probe node sizes with exact font metrics
  const probe = createCanvas(10, 10).getContext("2d");
  const measureNode = (n: DiagramNodeInput) => {
    probe.font = `600 13px ${MONO_FONT}`;
    const titleW = probe.measureText(n.kind ? `${n.kind} ${n.label}` : n.label).width + 52;
    probe.font = `400 11px ${MONO_FONT}`;
    const sigW = n.signature ? probe.measureText(n.signature).width : 0;
    const loc = splitLocation(n.location);
    const metaText = [loc.file ? `${loc.file}${loc.line}` : "", n.tag ?? ""].filter(Boolean).join(" · ");
    const subText = n.sublabel ?? "";
    const metaW = Math.max(probe.measureText(metaText).width, probe.measureText(subText).width);
    const w = Math.max(200, Math.min(340, Math.ceil(Math.max(titleW, sigW, metaW) + 32)));
    const h = 34 + (n.signature ? 18 : 0) + (metaText ? 17 : 0) + (subText ? 17 : 0) + 12;
    return { w, h: Math.max(60, h) };
  };

  // Build ELK compound graph (hierarchyHandling: INCLUDE_CHILDREN enables seamless cross-group orthogonal routing)
  const groupedNodeIds = new Set<string>();
  const elkChildren: ElkNode[] = [];
  const groupMeta = new Map<string, DiagramGroupInput>();

  for (const g of groups) {
    const members = g.nodeIds.map((id) => nodeMap.get(id)).filter((n): n is DiagramNodeInput => Boolean(n));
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
    let labelW = 0;
    if (e.label) {
      probe.font = `500 10.5px ${SANS_FONT}`;
      labelW = Math.ceil(probe.measureText(e.label).width + 12);
    }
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

  // Compute absolute coordinates for every node & group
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

  // Optional left directory tree + bottom focal code block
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

  const canvas = createCanvas(width * scale, height * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);

  // Background & main rounded panel
  ctx.fillStyle = p.canvas;
  ctx.fillRect(0, 0, width, height);

  roundRect(ctx, outerPad, outerPad, sheetW, sheetH, 24);
  ctx.fillStyle = p.sheet;
  ctx.fill();
  ctx.strokeStyle = p.border;
  ctx.lineWidth = 1;
  ctx.stroke();

  // Header
  ctx.textBaseline = "top";
  ctx.fillStyle = p.text;
  ctx.font = `700 22px ${SANS_FONT}`;
  ctx.fillText(input.title, outerPad + 28, outerPad + 22);
  if (input.subtitle) {
    ctx.fillStyle = p.textMuted;
    ctx.font = `400 13px ${MONO_FONT}`;
    ctx.fillText(truncate(ctx, input.subtitle, sheetW - 280), outerPad + 28, outerPad + 54);
  }
  const stats = `${groups.length ? `${groups.length} 分组 · ` : ""}${input.nodes.length} 节点 · ${edges.length} 调用`;
  ctx.font = `500 12px ${SANS_FONT}`;
  const sw = ctx.measureText(stats).width + 20;
  roundRect(ctx, outerPad + sheetW - 28 - sw, outerPad + 24, sw, 26, 999);
  ctx.fillStyle = p.pillBg;
  ctx.fill();
  ctx.fillStyle = p.pillText;
  ctx.textBaseline = "middle";
  ctx.fillText(stats, outerPad + sheetW - 28 - sw + 10, outerPad + 37);

  const bodyY = outerPad + headerH;
  ctx.strokeStyle = p.divider;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(outerPad, bodyY);
  ctx.lineTo(outerPad + sheetW, bodyY);
  if (showTree) {
    ctx.moveTo(outerPad + treeW, bodyY);
    ctx.lineTo(outerPad + treeW, bodyY + bodyH);
  }
  ctx.stroke();

  // Optional left project directory tree
  if (showTree) {
    ctx.textBaseline = "middle";
    ctx.fillStyle = p.textMuted;
    ctx.font = `600 11.5px ${SANS_FONT}`;
    ctx.fillText("项目目录与锚点", outerPad + 24, bodyY + 24);
    let ty = bodyY + 46;
    for (const row of treeRows) {
      const ix = outerPad + 20 + row.depth * 18;
      const my = ty + 16;
      if (row.isHub) {
        roundRect(ctx, outerPad + 14, ty + 2, treeW - 28, 28, 7);
        ctx.fillStyle = p.accentBg;
        ctx.fill();
        ctx.strokeStyle = p.accentBorder;
        ctx.lineWidth = 0.9;
        ctx.stroke();
      }
      ctx.strokeStyle = p.treeLine;
      ctx.lineWidth = 1;
      for (let d = 0; d < row.depth; d++) {
        const gx = outerPad + 26 + d * 18;
        ctx.beginPath();
        ctx.moveTo(gx, ty);
        ctx.lineTo(gx, ty + 32);
        ctx.stroke();
      }
      ctx.fillStyle = row.isHub ? p.accentText : row.kind === "folder" ? p.textSecondary : p.text;
      ctx.font = `${row.isHub ? 600 : 400} 12px ${MONO_FONT}`;
      ctx.fillText(truncate(ctx, row.kind === "folder" ? `▸ ${row.name}` : row.name, treeW - 108 - (ix - outerPad)), ix, my);
      if (row.line) {
        ctx.fillStyle = row.isHub ? p.accentText : p.textMuted;
        ctx.font = `400 11px ${MONO_FONT}`;
        const lw = ctx.measureText(row.line).width;
        ctx.fillText(row.line, outerPad + treeW - 22 - lw, my);
      }
      ty += 32;
    }
  }

  // 1) Draw ELK compound group containers
  for (const [gid, g] of groupMeta.entries()) {
    const box = absPos.get(`grp:${gid}`);
    if (!box) continue;
    const gx = contentGraphX + box.x;
    const gy = contentGraphY + box.y;
    roundRect(ctx, gx, gy, box.w, box.h, 20);
    ctx.fillStyle = p.groupBg;
    ctx.fill();
    ctx.strokeStyle = p.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.fillStyle = p.accentText;
    ctx.font = `700 12px ${SANS_FONT}`;
    ctx.fillText(g.label.toUpperCase(), gx + 18, gy + 24);
    if (g.sublabel) {
      ctx.fillStyle = p.textMuted;
      ctx.font = `400 11px ${MONO_FONT}`;
      const slw = ctx.measureText(g.sublabel).width;
      ctx.fillText(g.sublabel, gx + box.w - 18 - slw, gy + 24);
    }
  }

  // 2) Draw ELK orthogonal rounded edges (collision-free bend points computed by ELK!)
  ctx.lineWidth = 1.35;
  for (const e of laid.edges ?? []) {
    const container = (e as unknown as { container?: string }).container;
    const offset = container && container !== "root" ? absPos.get(container) : undefined;
    const ox = contentGraphX + (offset?.x ?? 0);
    const oy = contentGraphY + (offset?.y ?? 0);
    for (const sec of e.sections ?? []) {
      const pts = [
        { x: ox + sec.startPoint.x, y: oy + sec.startPoint.y },
        ...(sec.bendPoints ?? []).map((bp: { x: number; y: number }) => ({ x: ox + bp.x, y: oy + bp.y })),
        { x: ox + sec.endPoint.x, y: oy + sec.endPoint.y },
      ];
      ctx.strokeStyle = p.edge;
      drawRoundedPolyline(ctx, pts, 12);
      if (pts.length >= 2) {
        drawArrowHead(ctx, pts[pts.length - 2]!, pts[pts.length - 1]!, p.edge);
      }
    }
    for (const lbl of e.labels ?? []) {
      if (lbl.x === undefined || lbl.y === undefined || !lbl.text) continue;
      const lx = ox + lbl.x;
      const ly = oy + lbl.y;
      const lw = lbl.width ?? 48;
      const lh = lbl.height ?? 18;
      roundRect(ctx, lx, ly, lw, lh, 5);
      ctx.fillStyle = p.sheet;
      ctx.fill();
      ctx.fillStyle = p.textMuted;
      ctx.font = `500 10.5px ${SANS_FONT}`;
      ctx.textBaseline = "middle";
      ctx.fillText(lbl.text, lx + 6, ly + lh / 2);
    }
  }

  // 3) Draw node cards on top
  for (const n of input.nodes) {
    const box = absPos.get(n.id);
    if (!box) continue;
    const nx = contentGraphX + box.x;
    const ny = contentGraphY + box.y;
    const isHub = n.role === "hub";

    roundRect(ctx, nx, ny, box.w, box.h, 14);
    ctx.fillStyle = isHub ? p.accentBg : p.card;
    ctx.fill();
    ctx.strokeStyle = isHub ? p.accentBorder : p.border;
    ctx.lineWidth = isHub ? 1.25 : 1;
    ctx.stroke();

    let ty = ny + 12;
    const degIn = inDeg.get(n.id) ?? 0;
    const degOut = outDeg.get(n.id) ?? 0;
    const degText = degIn > 0 || degOut > 0 ? `↓${degIn} ↑${degOut}` : "";
    let degReserve = 0;
    if (degText) {
      ctx.font = `500 10px ${MONO_FONT}`;
      degReserve = Math.ceil(ctx.measureText(degText).width + 12);
      roundRect(ctx, nx + box.w - 10 - degReserve, ny + 10, degReserve, 17, 999);
      ctx.fillStyle = isHub ? p.sheet : p.pillBg;
      ctx.fill();
      ctx.fillStyle = isHub ? p.accentText : p.textMuted;
      ctx.textBaseline = "middle";
      ctx.fillText(degText, nx + box.w - 10 - degReserve + 6, ny + 18.5);
    }
    ctx.textBaseline = "top";
    ctx.fillStyle = isHub ? p.accentText : p.text;
    ctx.font = `600 13px ${MONO_FONT}`;
    ctx.fillText(truncate(ctx, n.kind ? `${n.kind} ${n.label}` : n.label, box.w - 30 - degReserve), nx + 14, ty);
    ty += 20;

    if (n.signature) {
      ctx.fillStyle = p.textSecondary;
      ctx.font = `400 11px ${MONO_FONT}`;
      ctx.fillText(truncate(ctx, n.signature, box.w - 28), nx + 14, ty);
      ty += 18;
    }

    const loc = splitLocation(n.location);
    const meta = [loc.file ? `${loc.file}${loc.line}` : "", n.tag ?? ""].filter(Boolean).join(" · ");
    if (meta) {
      ctx.fillStyle = isHub ? p.textSecondary : p.textMuted;
      ctx.font = `400 11px ${MONO_FONT}`;
      ctx.fillText(truncate(ctx, meta, box.w - 28), nx + 14, ty);
      ty += 17;
    }
    if (n.sublabel) {
      ctx.fillStyle = p.textSecondary;
      ctx.font = `400 11.5px ${SANS_FONT}`;
      ctx.fillText(truncate(ctx, n.sublabel, box.w - 28), nx + 14, ty);
    }
  }

  // Optional bottom focal source code block (tree mode)
  if (showTree && focalNode && focalLines.length > 0) {
    const cx = outerPad + treeW + 28;
    const cy = contentGraphY + graphH + 20;
    const cw = sheetW - treeW - 56;
    roundRect(ctx, cx, cy, cw, codeCardH, 16);
    ctx.fillStyle = p.card;
    ctx.fill();
    ctx.strokeStyle = p.border;
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.fillStyle = p.accentText;
    ctx.font = `600 13px ${MONO_FONT}`;
    const fh = `${focalNode.kind ? `${focalNode.kind} ` : ""}${focalNode.label}${focalNode.signature ? `  ${focalNode.signature}` : ""}`;
    ctx.fillText(truncate(ctx, fh, cw - 240), cx + 18, cy + 22);
    if (focalNode.location) {
      ctx.fillStyle = p.textMuted;
      ctx.font = `400 11.5px ${MONO_FONT}`;
      const lw = ctx.measureText(focalNode.location).width;
      ctx.fillText(focalNode.location, cx + cw - 18 - lw, cy + 22);
    }
    roundRect(ctx, cx + 14, cy + 40, cw - 28, 14 + focalLines.length * 21, 8);
    ctx.fillStyle = p.codeBg;
    ctx.fill();
    ctx.textBaseline = "top";
    ctx.fillStyle = p.textSecondary;
    ctx.font = `400 12.5px ${MONO_FONT}`;
    focalLines.forEach((line, i) => ctx.fillText(truncate(ctx, line, cw - 56), cx + 28, cy + 48 + i * 21));
  }

  // Footer
  const footerY = outerPad + sheetH - footerH;
  ctx.strokeStyle = p.divider;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(outerPad, footerY);
  ctx.lineTo(outerPad + sheetW, footerY);
  ctx.stroke();
  ctx.textBaseline = "middle";
  ctx.fillStyle = p.textMuted;
  ctx.font = `400 11.5px ${SANS_FONT}`;
  const hubSummary = [
    topFanIn ? `最高扇入: ${nodeMap.get(topFanIn[0])?.label ?? topFanIn[0]} (↓${topFanIn[1]})` : "",
    topFanOut ? `最高扇出: ${nodeMap.get(topFanOut[0])?.label ?? topFanOut[0]} (↑${topFanOut[1]})` : "",
    `孤立节点: ${isolatedCount}`,
    "ELK.js + Skia",
  ]
    .filter(Boolean)
    .join(" · ");
  ctx.fillText(hubSummary, outerPad + 28, footerY + footerH / 2);

  const buffer = canvas.toBuffer("image/png");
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
