import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { Splitter } from "./Splitter.js";
import {
  changeRatio,
  defaultDock,
  hitZone,
  measure,
  movePanel,
  panels,
  validTree,
  type Dock,
  type Panel,
  type Box,
  type Zone,
} from "./docking.js";

const key = "wb.dock.v1";
const labels = { chat: "对话", trace: "执行链路", sandbox: "沙箱工作区" };
const hints: Record<Zone, string> = {
  left: "靠左停放",
  right: "靠右停放",
  top: "停放到上方",
  bottom: "停放到下方",
  center: "交换位置",
};
const headers: Record<Panel, string> = {
  chat: ".workbench-header",
  trace: ".inspector-heading",
  sandbox: ".workspace-panel-head",
};
function load(): Dock {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (validTree(saved)) return saved;
  } catch {
    /* In-memory only */
  }
  return defaultDock;
}
const rect = ({ x, y, w, h }: Box) => ({ left: x, top: y, width: w, height: h });
type Drag = { source: Panel; id: number; startX: number; startY: number; active: boolean };
type Drop = { tree: Dock; box: Box; zone: Zone; panel: Panel };
export function DockPanels({
  visible,
  compact,
  children,
}: {
  visible: Panel[];
  compact: boolean;
  children: ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [tree, save] = useState(load);
  const [{ w, h }, size] = useState({ w: 0, h: 0 });
  const drag = useRef<Drag | null>(null);
  const [preview, show] = useState<Drop | null>(null);
  const [moving, setMoving] = useState(false);
  const { boxes, dividers } = measure(tree, visible, w, h);
  const enabled = !compact && visible.length > 1;
  function cancel() {
    drag.current = null;
    show(null);
    setMoving(false);
  }
  useLayoutEffect(() => {
    if (compact) return;
    const root = host.current!;
    const resize = () => size({ w: root.clientWidth, h: root.clientHeight });
    const observer = new ResizeObserver(resize);
    observer.observe(root);
    resize();
    return () => observer.disconnect();
  }, [compact]);
  useEffect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(tree));
    } catch {
      /* In-memory only */
    }
  }, [tree]);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    window.addEventListener("keydown", escape);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("keydown", escape);
      window.removeEventListener("blur", cancel);
    };
  }, []);
  function start(e: ReactPointerEvent<HTMLDivElement>) {
    if (
      !enabled ||
      !e.isPrimary ||
      e.button !== 0 ||
      !(e.target instanceof Element) ||
      e.target.closest("button,input,textarea,a,select,summary,[role=button],[contenteditable]")
    )
      return;
    const target = e.target;
    const source = visible.find((p) => target.closest(headers[p]));
    if (!source) return;
    e.preventDefault();
    drag.current = { source, id: e.pointerId, startX: e.clientX, startY: e.clientY, active: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function dropAt(e: ReactPointerEvent<HTMLDivElement>, source: Panel): Drop | null {
    const root = e.currentTarget;
    const bounds = root.getBoundingClientRect();
    if (
      !enabled ||
      !visible.includes(source) ||
      e.clientX < bounds.left ||
      e.clientY < bounds.top ||
      e.clientX > bounds.right ||
      e.clientY > bounds.bottom
    )
      return null;
    const x = e.clientX - bounds.left + root.scrollLeft,
      y = e.clientY - bounds.top + root.scrollTop;
    for (const target of visible) {
      const b = boxes[target];
      if (source === target || !b || x < b.x || x > b.x + b.w || y < b.y || y > b.y + b.h) continue;
      const zone = hitZone(b, x, y);
      const next = movePanel(tree, source, target, zone);
      return { tree: next, box: measure(next, visible, w, h).boxes[source]!, zone, panel: source };
    }
    return null;
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.active && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 6) return;
    d.active = true;
    setMoving(true);
    show(dropAt(e, d.source));
  }
  function finish(e: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const result = d.active && dropAt(e, d.source);
    if (result) save(result.tree);
    cancel();
  }
  const style: Record<string, string> = {};
  for (const p of panels) {
    const box = boxes[p];
    if (!box) continue;
    for (const [name, n] of Object.entries(rect(box))) style["--" + p + "-" + name] = n + "px";
  }
  return (
    <div
      ref={host}
      className={
        compact
          ? "wb-contents"
          : "wb-panels" +
            (enabled ? " can-dock" : "") +
            (moving ? " is-dragging" : "") +
            panels
              .filter((p) => !visible.includes(p))
              .map((p) => " no-" + p)
              .join("")
      }
      style={style as CSSProperties}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={finish}
      onLostPointerCapture={cancel}
      onPointerCancel={cancel}
    >
      {children}
      {!compact &&
        dividers.map(({ branch, box, size, value, min, max }, i) => (
          <div className="wb-handle" style={rect(box)} key={i}>
            <Splitter
              horizontal={branch.axis === "y"}
              extent={size}
              value={value}
              min={min}
              max={max}
              label={i === 0 ? "调整主面板大小" : "调整次面板大小"}
              change={(v) => save(changeRatio(tree, branch, Math.max(min, Math.min(v, max))))}
              reset={() => save(changeRatio(tree, branch, 50))}
            />
          </div>
        ))}
      {preview && (
        <div className="wb-snap" style={rect(preview.box)}>
          <span>
            {labels[preview.panel]} · {hints[preview.zone]}
          </span>
        </div>
      )}
    </div>
  );
}
