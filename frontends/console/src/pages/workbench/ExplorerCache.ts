import type { ApiClient, WorkspaceRequest, WorkspaceResponse } from "@agent-platform/api-contracts";

type Listing = Extract<WorkspaceResponse, { action: "list" }>;
type Preview = Extract<WorkspaceResponse, { action: "preview" }>;
// One instance per mounted workspace and configuration revision. Never persist file bytes.
export class ExplorerCache {
  private values = new Map<string, { time: number; value: Listing | Preview; size: number }>();
  private pending = new Map<string, Promise<Listing | Preview>>();
  private timer?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private bytes = 0;
  constructor(
    private api: ApiClient,
    private mode: WorkspaceRequest["mode"],
    private revision: number,
  ) {}
  peekList(path: string) {
    return this.values.get("list0:" + path)?.value as Listing | undefined;
  }
  peekPreview(path: string) {
    return this.values.get("preview:" + path)?.value as Preview | undefined;
  }
  list(path: string, offset = 0) {
    return this.read("list" + offset + ":" + path, {
      action: "list",
      path,
      offset,
      mode: this.mode,
      revision: this.revision,
    }) as Promise<Listing>;
  }
  preview(path: string) {
    return this.read("preview:" + path, {
      action: "preview",
      path,
      mode: this.mode,
      revision: this.revision,
    }) as Promise<Preview>;
  }
  private read(key: string, input: WorkspaceRequest) {
    const hit = this.values.get(key);
    if (hit && Date.now() - hit.time < 8000) {
      this.values.delete(key);
      this.values.set(key, hit);
      return Promise.resolve(hit.value);
    }
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const generation = this.generation;
    const request = this.api
      .workspace(input)
      .then((r) => {
        if (r.action !== "list" && r.action !== "preview") throw new Error("工作区响应异常");
        if (generation === this.generation) {
          const size =
            r.action === "list"
              ? JSON.stringify(r.entries).length
              : (r.png?.length ?? r.text.length);
          this.bytes += size - (this.values.get(key)?.size ?? 0);
          this.values.delete(key);
          this.values.set(key, { value: r, size, time: Date.now() });
          while (this.values.size > 80 || this.bytes > 12000000) {
            const first = this.values.keys().next().value!;
            this.bytes -= this.values.get(first)!.size;
            this.values.delete(first);
          }
        }
        return r;
      })
      .finally(() => {
        if (generation === this.generation) this.pending.delete(key);
      });
    this.pending.set(key, request);
    return request;
  }
  prefetch(path: string, folder: boolean) {
    this.cancel();
    this.timer = setTimeout(() => {
      if (this.pending.size < 3)
        void (folder ? this.list(path) : this.preview(path)).catch(() => {});
    }, 90);
  }
  cancel() {
    clearTimeout(this.timer);
  }
  clear() {
    this.cancel();
    this.generation++;
    this.values.clear();
    this.pending.clear();
    this.bytes = 0;
  }
}
