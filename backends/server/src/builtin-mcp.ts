import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { HttpError } from "./errors.js";

/**
 * Contract for any built-in MCP server registered on the platform.
 * Registering a plugin with BuiltinMcpRegistry automatically exposes:
 * - Console navigation & declarative settings UI (/api/v1/mcp/builtins)
 * - Agent tool catalog discovery & assignment (AgentMcp)
 * - Runtime tool execution under policy checks
 */
export interface BuiltinMcpPlugin {
  readonly id: string;
  builtinView(): BuiltinMcpView;
  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView;
  resetDefaults?(): BuiltinMcpView;
  checkBuiltin?(): Promise<BuiltinMcpView>;
  revealSecret?(key: string): string | null;
  tools(): ToolCatalogEntry[];
}

export class BuiltinMcpRegistry {
  private readonly plugins = new Map<string, BuiltinMcpPlugin>();

  register(plugin: BuiltinMcpPlugin): this {
    if (this.plugins.has(plugin.id)) {
      throw new Error(`Builtin MCP plugin already registered: ${plugin.id}`);
    }
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  list(): BuiltinMcpView[] {
    return [...this.plugins.values()].map((plugin) => plugin.builtinView());
  }

  get(id: string): BuiltinMcpPlugin {
    const plugin = this.plugins.get(id);
    if (!plugin) throw new HttpError(404, "BUILTIN_MCP_NOT_FOUND", `内置 MCP 服务不存在：${id}`);
    return plugin;
  }

  patch(id: string, input: BuiltinMcpPatch): BuiltinMcpView {
    return this.get(id).patchBuiltin(input);
  }

  resetDefaults(): BuiltinMcpView[] {
    return [...this.plugins.values()].map((plugin) =>
      plugin.resetDefaults ? plugin.resetDefaults() : plugin.builtinView(),
    );
  }

  async check(id: string): Promise<BuiltinMcpView> {
    const plugin = this.get(id);
    if (!plugin.checkBuiltin) {
      throw new HttpError(400, "CHECK_UNSUPPORTED", `内置 MCP ${id} 不支持连通检查`);
    }
    return plugin.checkBuiltin();
  }

  revealSecret(id: string, key: string): { value: string | null } {
    const plugin = this.get(id);
    if (!plugin.revealSecret) return { value: null };
    return { value: plugin.revealSecret(key) };
  }

  tools(): ToolCatalogEntry[] {
    return [...this.plugins.values()].flatMap((plugin) => plugin.tools());
  }

  agentToolViews(): { id: string; name: string; server: string; available: boolean }[] {
    return [...this.plugins.values()].flatMap((plugin) => {
      const view = plugin.builtinView();
      const enabledToolsets = new Set(
        view.toolsets.filter((group) => group.enabled).map((group) => group.id),
      );
      return view.tools.map((tool) => ({
        id: tool.name,
        name: tool.name,
        server: tool.toolset ? `${view.navLabel} · ${tool.toolset}` : view.navLabel,
        available:
          view.enabled &&
          (!tool.toolset || !view.toolsets.length || enabledToolsets.has(tool.toolset)),
      }));
    });
  }
}
