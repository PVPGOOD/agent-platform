import { lazy, Suspense, type CSSProperties, useMemo, useEffect, useState, useRef } from "react";
import {
  Folder,
  FileText,
  FolderOpen,
  ChevronRight,
  RefreshCw,
  Terminal,
  Trash2,
  Play,
  ArrowUp,
  Upload,
} from "lucide-react";
import type { ApiClient, WorkspaceResponse, WorkspaceRequest } from "@agent-platform/api-contracts";
import { Dialog } from "../components/ui/Dialog.js";
import { Button } from "../components/ui/Button.js";

import { Splitter, useRatio } from "./workbench/Splitter.js";
import { ExplorerCache } from "./workbench/ExplorerCache.js";
const InteractiveTerminal = lazy(() => import("./workbench/InteractiveTerminal.js"));
const FilePreview = lazy(() => import("./workbench/FilePreview.js"));
type Listing = Extract<WorkspaceResponse, { action: "list" }>;
type Preview = Extract<WorkspaceResponse, { action: "preview" }>;
type Props = {
  conversationKey?: string | undefined;
  api: ApiClient;
  revision: number;
  mode: WorkspaceRequest["mode"];
  close(): void;
  inline?: boolean;
  active?: boolean;
};
const message = (err: unknown) => (err instanceof Error ? err.message : "工作区请求失败");

export function SandboxWorkspace({
  conversationKey,
  api,
  revision,
  mode,
  close,
  inline,
  active = true,
}: Props) {
  const cache = useMemo(() => new ExplorerCache(api, mode, revision), [api, mode, revision]);
  const tree = useRatio("tree", 29, 18, 58);
  const height = useRatio("terminal", 32, 18, 70);
  const [menu, setMenu] = useState<{ x: number; y: number; path: string; directory: boolean }>();
  const [remove, setRemove] = useState<typeof menu>();
  const [note, setNote] = useState("");
  const [drag, setDrag] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [dir, setDir] = useState("");
  const [file, setFile] = useState("");
  const [listing, setListing] = useState<Listing>();
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [filter, setFilter] = useState("");
  const [tick, refresh] = useState(0);
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);

  const [command, setCommand] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const history = useRef<string[]>([]);
  const cursor = useRef(0);
  const output = useRef<HTMLPreElement>(null);
  const parts = dir ? dir.split("/") : [];
  function navigate(path: string) {
    setDir(path);
    setFilter("");
    setFile("");
    setPreview(undefined);
    setPreviewError("");
    setListing(cache.peekList(path));
    setNote("");
    setOffset(0);
    refresh((t) => t + 1);
  }
  function reload() {
    cache.clear();
    setOffset(0);
    refresh((t) => t + 1);
  }
  useEffect(() => {
    if (!active) return;
    let live = true;
    setError("");
    cache
      .list(dir, offset)
      .then((r) => {
        if (!live) return;
        setListing((prev) =>
          offset && prev ? { ...r, entries: [...prev.entries.slice(0, offset), ...r.entries] } : r,
        );
      })
      .catch((err) => {
        if (live) setError(message(err));
      });
    return () => {
      live = false;
    };
  }, [dir, offset, active, tick, cache]);
  useEffect(() => {
    if (!active || !file) return;
    let live = true;
    setPreviewError("");
    cache
      .preview(file)
      .then((r) => {
        if (live) setPreview(r);
      })
      .catch((err) => {
        if (live) {
          setPreview(undefined);
          setPreviewError(message(err));
        }
      });
    return () => {
      live = false;
    };
  }, [file, tick, active, cache]);
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(undefined);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(undefined);
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);
  useEffect(() => () => cache.clear(), [cache]);
  useEffect(() => {
    if (!active || !listing) return;
    const timer = setTimeout(() => {
      // Warm the nearest directory and readme without recursively walking the volume.
      const folder = listing.entries.find(
        (e) => e.directory && !e.name.startsWith(".") && e.name !== "node_modules",
      );
      const readme = listing.entries.find((e) => !e.directory && /^readme\.md$/i.test(e.name));
      if (folder) void cache.list([dir, folder.name].filter(Boolean).join("/")).catch(() => {});
      if (readme) void cache.preview([dir, readme.name].filter(Boolean).join("/")).catch(() => {});
    }, 350);
    return () => clearTimeout(timer);
  }, [active, listing, dir, cache]);
  function select(path: string, directory: boolean) {
    if (directory) {
      navigate(path);
      return;
    }
    if (path === file) {
      reload();
      return;
    }
    setFile(path);
    setPreviewError("");
    setPreview(cache.peekPreview(path));
  }
  async function upload(files: File[]) {
    if (busy || !files.length) return;
    setBusy(true);
    const failures: string[] = [];
    let count = 0;
    try {
      for (const f of files) {
        try {
          setNote("正在上传 " + f.name);
          if (f.size > 8 * 1024 * 1024) throw new Error("超过 8 MiB");
          const data = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(new Error("读取失败"));
            reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
            reader.readAsDataURL(f);
          });
          await api.workspace({
            action: "upload",
            mode,
            revision,
            conversationKey,
            path: [dir, f.name].filter(Boolean).join("/"),
            data,
          });
          count++;
        } catch (err) {
          failures.push(f.name + " " + message(err));
        }
      }
      setNote("已上传 " + count + " 个文件" + (failures.length ? " · " + failures.join("；") : ""));
    } finally {
      setBusy(false);
      reload();
    }
  }
  async function trash() {
    if (!remove || busy) return;
    setBusy(true);
    try {
      const result = await api.workspace({
        action: "delete",
        mode,
        revision,
        conversationKey,
        path: remove.path,
      });
      if (result.action === "delete") setNote("已移至 " + result.trash);
      if (file === remove.path) {
        setFile("");
        setPreview(undefined);
      }
      reload();
    } catch (err) {
      setNote(message(err));
    } finally {
      setRemove(undefined);
      setBusy(false);
    }
  }
  useEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [log]);
  async function run() {
    const cmd = command.trim();
    if (!cmd || busy || !listing?.terminal) return;
    setCommand("");
    setBusy(true);
    history.current = [...history.current, cmd].slice(-50);
    cursor.current = history.current.length;
    setLog((lines) => [...lines.slice(-38), (dir || ".") + " $ " + cmd]);
    try {
      const r = await api.workspace({ action: "exec", mode, revision, path: dir, command: cmd });
      if (r.action === "exec") {
        setLog((lines) => [
          ...lines,
          [r.stdout, r.stderr, r.truncated ? "输出已截断" : "", "退出码 " + r.exitCode]
            .filter(Boolean)
            .join("\n"),
        ]);
        reload();
      }
    } catch (err) {
      setLog((lines) => [...lines, message(err)]);
    } finally {
      setBusy(false);
    }
  }
  const entries = listing?.entries.filter((e) =>
    e.name.toLowerCase().includes(filter.toLowerCase()),
  );
  const browser = (
    <div
      className="sandbox-browser"
      style={{ "--sb-tree": tree.value + "%", "--sb-height": height.value + "%" } as CSSProperties}
    >
      <div className="sb-path">
        <button
          aria-label="上一级"
          disabled={!dir || busy}
          onClick={() => navigate(parts.slice(0, -1).join("/"))}
        >
          <ArrowUp size={16} />
        </button>
        <nav aria-label="工作区路径">
          {["工作区", ...parts].map((name, i) => (
            <button key={i} disabled={busy} onClick={() => navigate(parts.slice(0, i).join("/"))}>
              {i === 0 ? <FolderOpen size={16} /> : <ChevronRight size={14} />}
              {name}
            </button>
          ))}
        </nav>
        <input
          hidden
          type="file"
          multiple
          ref={picker}
          onChange={(e) => {
            void upload(Array.from(e.target.files ?? []));
            e.target.value = "";
          }}
        />
        <button
          title="上传到当前目录"
          aria-label="上传文件"
          disabled={busy || !listing?.terminal}
          onClick={() => picker.current?.click()}
        >
          <Upload size={16} />
        </button>
        <button aria-label="刷新工作区" disabled={busy} onClick={reload}>
          <RefreshCw size={16} />
        </button>
      </div>
      <div
        className={"sb-main" + (drag ? " sb-drag" : "")}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.stopPropagation();
          if (listing?.terminal) setDrag(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setDrag(false);
          if (listing?.terminal) void upload(Array.from(e.dataTransfer.files));
        }}
      >
        {drag && <div className="sb-drop">松开上传到 /{dir}</div>}
        <aside>
          <input
            aria-label="筛选当前目录"
            placeholder="筛选已加载的文件"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {note && (
            <button
              className="sb-note"
              role="status"
              title={note + " · 点击关闭"}
              onClick={() => setNote("")}
            >
              {note}
            </button>
          )}
          <div className="sb-entries" onScroll={() => setMenu(undefined)}>
            {error ? (
              <p role="alert">{error}</p>
            ) : !listing ? (
              <p>正在读取…</p>
            ) : !entries?.length ? (
              <p>{filter ? "无匹配项" : "空目录"}</p>
            ) : (
              entries.map((e) => {
                const path = [dir, e.name].filter(Boolean).join("/");
                return (
                  <button
                    key={path}
                    title={e.name}
                    disabled={busy}
                    aria-pressed={file === path}
                    onClick={() => select(path, e.directory)}
                    onPointerEnter={() => cache.prefetch(path, e.directory)}
                    onFocus={() => cache.prefetch(path, e.directory)}
                    onPointerLeave={() => cache.cancel()}
                    onBlur={() => cache.cancel()}
                    onKeyDown={(event) => {
                      if (event.key === "Delete" && listing?.terminal)
                        setRemove({ path, directory: e.directory, x: 0, y: 0 });
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      const r = event.currentTarget.closest(".sb-main")!.getBoundingClientRect();
                      setMenu({
                        path,
                        directory: e.directory,
                        x: Math.min(r.width - 154, Math.max(0, event.clientX - r.left)),
                        y: Math.max(0, Math.min(r.height - 102, event.clientY - r.top)),
                      });
                    }}
                  >
                    {e.directory ? <Folder size={16} /> : <FileText size={16} />}
                    <span>{e.name}</span>
                    {e.directory && <ChevronRight size={14} />}
                  </button>
                );
              })
            )}
            {listing && listing.total > listing.entries.length && (
              <button onClick={() => setOffset(listing.entries.length)}>
                加载更多 · {listing.entries.length}/{listing.total}
              </button>
            )}
          </div>
        </aside>
        <Splitter {...tree} label="调整目录宽度" />
        <Suspense fallback={<div className="sb-empty">加载预览…</div>}>
          <FilePreview key={file} file={file} preview={preview} error={previewError} />
        </Suspense>
        {menu && (
          <div ref={menuRef} className="sb-menu" role="menu" style={{ left: menu.x, top: menu.y }}>
            <button
              role="menuitem"
              onClick={() => {
                select(menu.path, menu.directory);
                setMenu(undefined);
              }}
            >
              <FolderOpen size={15} />
              打开
            </button>
            <button
              role="menuitem"
              disabled={busy || !listing?.terminal}
              onClick={() => {
                setRemove(menu);
                setMenu(undefined);
              }}
            >
              <Trash2 size={15} />
              删除
            </button>
          </div>
        )}
      </div>
      <Dialog
        open={!!remove}
        onClose={() => setRemove(undefined)}
        busy={busy}
        title={remove?.directory ? "删除文件夹？" : "删除文件？"}
        description={(remove?.path ?? "") + " 将连同内容移入工作区的 .workspace-trash 目录。"}
      >
        <div className="row">
          <Button disabled={busy} onClick={() => setRemove(undefined)}>
            取消
          </Button>
          <Button variant="danger" loading={busy} disabled={busy} onClick={() => void trash()}>
            确认删除
          </Button>
        </div>
      </Dialog>
      <Splitter {...height} horizontal reverse label="调整终端高度" />
      {mode === "docker" ? (
        <Suspense fallback={<div className="sb-empty">加载终端…</div>}>
          <InteractiveTerminal api={api} revision={revision} dir={dir} refresh={reload} />
        </Suspense>
      ) : (
        <div className="sb-terminal">
          <header>
            <Terminal size={16} />
            <span>终端 · 宿主机</span>
            <small>{busy ? "执行中…" : "每条命令独立执行"}</small>
            <button
              aria-label="清空终端"
              disabled={busy}
              onClick={() => {
                setLog([]);
                history.current = [];
                cursor.current = 0;
              }}
            >
              <Trash2 size={15} />
            </button>
          </header>
          <pre role="log" ref={output}>
            {log.join("\n") ||
              (listing && !listing.terminal
                ? "宿主机终端需要配置管理 API 令牌"
                : "命令在当前目录运行，↑ ↓ 切换历史命令")}
          </pre>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run();
            }}
          >
            <code title={dir}>{dir || "."} $</code>
            <input
              aria-label="终端命令"
              disabled={!listing?.terminal}
              readOnly={busy}
              autoComplete="off"
              spellCheck={false}
              placeholder={
                mode === "host" ? "直接在本机执行，请核实命令" : "输入命令，按 Enter 执行"
              }
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              onKeyDown={(e) => {
                if (busy || e.nativeEvent.isComposing || !["ArrowUp", "ArrowDown"].includes(e.key))
                  return;
                e.preventDefault();
                cursor.current = Math.max(
                  0,
                  Math.min(history.current.length, cursor.current + (e.key === "ArrowUp" ? -1 : 1)),
                );
                setCommand(history.current[cursor.current] ?? "");
              }}
            />
            <Button
              type="submit"
              iconOnly
              variant="primary"
              loading={busy}
              disabled={!listing?.terminal || !command.trim() || busy}
              aria-label="执行命令"
            >
              <Play size={15} />
            </Button>
          </form>
        </div>
      )}
    </div>
  );
  if (inline) return browser;
  return (
    <Dialog
      open
      wide="expanded"
      busy={busy}
      onClose={close}
      title="沙箱工作区"
      description={mode === "docker" ? "Docker · /workspace" : "宿主机 · 工作目录"}
    >
      {browser}
    </Dialog>
  );
}
