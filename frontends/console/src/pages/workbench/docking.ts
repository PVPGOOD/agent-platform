export type Panel = "chat" | "trace" | "sandbox";
export type Zone = "left" | "right" | "top" | "bottom" | "center";
export type Branch = { axis: "x" | "y"; ratio: number; first: Dock; second: Dock };
export type Dock = Panel | Branch;
export type Box = { x: number; y: number; w: number; h: number };
export const defaultDock: Dock = {
  axis: "x",
  ratio: 42,
  first: "chat",
  second: { axis: "y", ratio: 33, first: "trace", second: "sandbox" },
};
export const panels: Panel[] = ["chat", "trace", "sandbox"];
const gutter = 12;
export function validTree(value: unknown): value is Dock {
  const remaining = new Set<string>(panels);
  function visit(n: unknown, depth: number): boolean {
    if (typeof n === "string") return remaining.delete(n);
    if (!n || typeof n !== "object" || depth >= 2) return false;
    const b = n as Branch;
    return (
      (b.axis === "x" || b.axis === "y") &&
      Number.isFinite(b.ratio) &&
      b.ratio > 0 &&
      b.ratio < 100 &&
      visit(b.first, depth + 1) &&
      visit(b.second, depth + 1)
    );
  }
  return visit(value, 0) && remaining.size === 0;
}
export function movePanel(tree: Dock, source: Panel, target: Panel, zone: Zone): Dock {
  if (source === target) return tree;
  const axis = zone === "left" || zone === "right" ? "x" : "y";
  const before = zone === "top" || zone === "left";
  function move(node: Dock): Dock | null {
    if (typeof node === "string") {
      if (zone === "center") return node === source ? target : node === target ? source : node;
      if (node === source) return null;
      if (node !== target) return node;
      return { axis, ratio: 50, first: before ? source : target, second: before ? target : source };
    }
    const first = move(node.first),
      second = move(node.second);
    return first && second ? { ...node, first, second } : (first ?? second);
  }
  return move(tree) ?? tree;
}
export function changeRatio(tree: Dock, branch: Branch, ratio: number): Dock {
  if (typeof tree === "string") return tree;
  if (tree === branch) return { ...tree, ratio: Math.max(1, Math.min(99, ratio)) };
  return {
    ...tree,
    first: changeRatio(tree.first, branch, ratio),
    second: changeRatio(tree.second, branch, ratio),
  };
}
export function hitZone(box: Box, x: number, y: number): Zone {
  const dx = (x - box.x) / box.w,
    dy = (y - box.y) / box.h;
  const distance = [dx, 1 - dx, dy, 1 - dy];
  const nearest = Math.min(...distance);
  return nearest > 0.26
    ? "center"
    : (["left", "right", "top", "bottom"] as const)[distance.indexOf(nearest)]!;
}
type Divider = { box: Box; branch: Branch; size: number; value: number; min: number; max: number };
type Dimensions = { w: number; h: number };
const limits: Record<Panel, Dimensions> = {
  chat: { w: 345, h: 415 },
  trace: { w: 290, h: 150 },
  sandbox: { w: 390, h: 375 },
};
// Omit hidden leaves only while measuring. Each separator keeps its original branch identity.
export function measure(tree: Dock, visible: Panel[], width: number, height: number) {
  const boxes: Partial<Record<Panel, Box>> = {};
  const dividers: Divider[] = [];
  type Node = Dimensions & { place: (box: Box) => void };
  function build(n: Dock): Node | null {
    if (typeof n === "string")
      return visible.includes(n)
        ? {
            ...limits[n],
            place: (box) => {
              boxes[n] = box;
            },
          }
        : null;
    const a = build(n.first),
      b = build(n.second);
    if (!a || !b) return a ?? b;
    const across = n.axis === "x",
      dim = across ? "w" : "h";
    return {
      w: across ? a.w + gutter + b.w : Math.max(a.w, b.w),
      h: across ? Math.max(a.h, b.h) : a.h + gutter + b.h,
      place(box) {
        const size = box[dim] - gutter;
        const first = Math.round(Math.max(a[dim], Math.min(size - b[dim], (size * n.ratio) / 100)));
        const edge = box[n.axis] + first;
        dividers.push({
          box: { ...box, [n.axis]: edge, [dim]: gutter },
          branch: n,
          size,
          value: (100 * first) / size,
          min: (100 * a[dim]) / size,
          max: (100 * (size - b[dim])) / size,
        });
        a.place({ ...box, [dim]: first });
        b.place({ ...box, [n.axis]: edge + gutter, [dim]: size - first });
      },
    };
  }
  const root = build(tree);
  if (root) root.place({ x: 0, y: 0, w: Math.max(root.w, width), h: Math.max(root.h, height) });
  return { boxes, dividers };
}
