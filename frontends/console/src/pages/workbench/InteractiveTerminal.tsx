import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Terminal as Icon, RotateCw, Trash2, FolderInput, OctagonPause } from "lucide-react";
import type { ApiClient } from "@agent-platform/api-contracts";

export default function InteractiveTerminal({
  api,
  revision,
  dir,
  refresh,
}: {
  api: ApiClient;
  revision: number;
  dir: string;
  refresh(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const send = useRef<(text: string) => void>(() => {});
  const [session, restart] = useState({ path: dir });
  const [status, setStatus] = useState("连接中");
  const onRefresh = useRef(refresh);
  onRefresh.current = refresh;
  useEffect(() => {
    const node = ref.current!;
    const term = new Terminal({
      fontFamily: '"Cascadia Code", Consolas, monospace',
      fontSize: 13,
      scrollback: 5000,
      cursorBlink: true,
      theme: { background: "#151817", foreground: "#e9efec", cursor: "#c1dacd" },
      allowProposedApi: false,
    });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(node);
    const resize = () => {
      if (node.clientWidth > 50 && node.clientHeight > 20) fit.fit();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    let stopped = false,
      id = "",
      queue = Promise.resolve(),
      dirty = false,
      refreshTimer: number | undefined;
    const base = { mode: "docker" as const, path: session.path, revision };
    const size = () => ({ cols: Math.min(500, term.cols), rows: Math.min(200, term.rows) });
    let disconnectedOnce = false;
    function disconnected() {
      if (!stopped && !disconnectedOnce) {
        disconnectedOnce = true;
        setStatus("已断开");
        term.write("\r\n[已断开，点击重新连接]\r\n");
      }
    }
    let buffer = "",
      flushTimer: number | undefined;
    function flush() {
      flushTimer = undefined;
      let text = buffer;
      buffer = "";
      do {
        let end = 4096;
        if (text.length > end && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
        const data = text.slice(0, end);
        text = text.slice(end);
        queue = queue
          .then(async () => {
            if (!stopped) await api.workspace({ ...base, action: "input", id, data, ...size() });
          })
          .catch(disconnected);
      } while (text);
    }
    function input(text: string) {
      if (!id || stopped || disconnectedOnce) return;
      if (/[\r\n]/.test(text)) dirty = true;
      buffer += text;
      if (flushTimer === undefined) flushTimer = window.setTimeout(flush, 12);
    }
    send.current = input;
    term.onData(input);
    term.onResize(() => input(""));
    async function connect() {
      setStatus("连接中");
      const opened = await api.workspace({ ...base, action: "open", ...size() });
      if (opened.action !== "open") return;
      id = opened.id;
      if (stopped) {
        await api.workspace({ ...base, action: "close", id });
        return;
      }
      setStatus("已连接");
      input("");
      while (!stopped && !disconnectedOnce) {
        const r = await api.workspace({ ...base, action: "poll", id });
        if (stopped || r.action !== "poll") return;
        if (r.data) await new Promise<void>((resolve) => term.write(r.data, resolve));
        if (dirty && r.data) {
          clearTimeout(refreshTimer);
          refreshTimer = window.setTimeout(() => {
            dirty = false;
            onRefresh.current();
          }, 600);
        }
        if (r.done) {
          id = "";
          disconnected();
          return;
        }
      }
    }
    const start = window.setTimeout(() => void connect().catch(disconnected), 0);
    return () => {
      stopped = true;
      clearTimeout(flushTimer);
      clearTimeout(start);
      clearTimeout(refreshTimer);
      observer.disconnect();
      if (id) void api.workspace({ ...base, action: "close", id }).catch(() => {});
      term.dispose();
      terminal.current = null;
    };
  }, [api, revision, session]);
  return (
    <div className="sb-terminal sb-interactive">
      <header>
        <Icon size={16} />
        <span>Bash · {status}</span>
        <button
          aria-label="切换到浏览目录"
          title="将 cd 命令填入终端，按回车执行"
          onClick={() => {
            const path = "/workspace" + (dir ? "/" + dir : "");
            terminal.current?.paste("cd -- '" + path.replaceAll("'", "'\\''") + "'");
            terminal.current?.focus();
          }}
        >
          <FolderInput size={15} />
        </button>
        <button aria-label="中断命令" title="中断命令 Ctrl+C" onClick={() => send.current("\x03")}>
          <OctagonPause size={15} />
        </button>
        <button aria-label="清空终端" title="清空终端" onClick={() => terminal.current?.clear()}>
          <Trash2 size={15} />
        </button>
        <button
          aria-label="重新连接"
          title="在当前目录重新连接"
          onClick={() => restart({ path: dir })}
        >
          <RotateCw size={15} />
        </button>
      </header>
      <div className="sb-xterm" ref={ref} />
    </div>
  );
}
