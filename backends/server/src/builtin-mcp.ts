import type {
  BuiltinMcpPatch,
  BuiltinMcpView,
  McpUiRequest,
  McpUiResponse,
} from "@agent-platform/api-contracts";
import type { ToolCatalogEntry } from "@agent-platform/tools";
import { HttpError } from "./errors.js";

/**
 * Contract for any built-in or extension-mounted MCP server registered on the platform.
 * Registering a plugin with BuiltinMcpRegistry automatically exposes:
 * - Console navigation & declarative settings UI (/api/v1/mcp/builtins)
 * - Optional declarative Host UI Component Kit views (/api/v1/mcp/builtins/:id/ui/:viewId)
 * - Agent tool catalog discovery & assignment (AgentMcp)
 * - Runtime tool execution under policy checks
 */
export interface BuiltinMcpPlugin {
  readonly id: string;
  /** Optional list of Agent IDs that automatically include all current & future tools of this plugin. */
  readonly defaultAssignAgents?: readonly string[];
  builtinView(): BuiltinMcpView;
  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView;
  resetDefaults?(): BuiltinMcpView;
  checkBuiltin?(): Promise<BuiltinMcpView>;
  revealSecret?(key: string): string | null;
  renderUiView?(viewId: string, request: McpUiRequest): Promise<McpUiResponse>;
  invokeAction?(actionId: string, payload: unknown): Promise<unknown>;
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

  upsert(plugin: BuiltinMcpPlugin): this {
    this.plugins.set(plugin.id, plugin);
    return this;
  }

  unregister(id: string): boolean {
    return this.plugins.delete(id);
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  defaultAssignAgentsFor(agentId: string): string[] {
    return [...this.plugins.values()]
      .filter((plugin) => plugin.defaultAssignAgents?.includes(agentId))
      .map((plugin) => plugin.id);
  }

  toolIdsForServer(serverId: string): string[] {
    const plugin = this.plugins.get(serverId);
    if (!plugin) return [];
    return plugin.tools().map((entry) => entry.contract.name);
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

  async renderUiView(id: string, viewId: string, request: McpUiRequest): Promise<McpUiResponse> {
    const plugin = this.get(id);
    if (!plugin.renderUiView) {
      throw new HttpError(404, "UI_VIEW_NOT_SUPPORTED", `MCP ${id} 未提供组件视图`);
    }
    return plugin.renderUiView(viewId, request);
  }

  async invokeAction(id: string, actionId: string, payload: unknown): Promise<unknown> {
    const plugin = this.get(id);
    if (!plugin.invokeAction) {
      throw new HttpError(404, "ACTION_NOT_SUPPORTED", `MCP ${id} 未提供扩展动作接口`);
    }
    return plugin.invokeAction(actionId, payload);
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
