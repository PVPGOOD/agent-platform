import { createHash } from "node:crypto";
import type { McpCatalog, McpReview } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  canImportMcpInput,
  discoverMcpTools,
  invokeMcpTool,
  projectMcpInput,
  ToolPolicyError,
  type RemoteMcpTool,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import { mcpEndpointsSchema } from "./config.js";
import { HttpError } from "./errors.js";
import { officialMcpEvidence, type OfficialMcpServer } from "./official-mcp.js";

type Tool = McpCatalog["servers"][number]["tools"][number] & { fingerprint: string };
type Server = {
  endpoint: string;
  revision: number;
  tools: Tool[];
  enabled?: boolean;
  status?: "ok" | "unavailable";
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const fingerprint = (tool: RemoteMcpTool) => hash(JSON.stringify(tool));
const toolIdentifier = (id: string, name: string) =>
  `mcp_${hash(JSON.stringify([id, name])).slice(0, 32)}`;

export class McpExtensions {
  private readonly baseEndpoints: Map<string, URL>;
  private readonly endpoints: Map<string, URL>;
  private readonly official: Record<string, OfficialMcpServer>;
  private readonly refreshing = new Set<string>();

  constructor(
    private readonly store: PlatformStore,
    endpoints: Record<string, string>,
    official: Readonly<Record<string, OfficialMcpServer>> = {},
  ) {
    this.baseEndpoints = new Map(
      Object.entries(mcpEndpointsSchema.parse(endpoints)).map(([id, url]) => [id, new URL(url)]),
    );
    this.official = { ...official };
    this.endpoints = new Map(this.baseEndpoints);
    for (const [id, preset] of Object.entries(this.official))
      if (!this.endpoints.has(id)) this.endpoints.set(id, new URL(preset.url));
  }

  /** Replace dynamic official presets cleanly without dropping user-configured endpoints. */
  reloadOfficialPresets(presets: Readonly<Record<string, OfficialMcpServer>>): void {
    for (const key of Object.keys(this.official)) delete this.official[key];
    Object.assign(this.official, presets);
    this.endpoints.clear();
    for (const [id, url] of this.baseEndpoints) this.endpoints.set(id, url);
    for (const [id, preset] of Object.entries(this.official)) {
      if (!this.endpoints.has(id)) this.endpoints.set(id, new URL(preset.url));
    }
  }

  private preset(id: string, endpoint: URL): OfficialMcpServer | undefined {
    const preset = this.official[id];
    return preset && endpoint.href === preset.url ? preset : undefined;
  }

  private state(id: string, endpoint: URL): Server {
    const stored = this.store.settings.get<Server>(`mcp:${id}`);
    if (stored?.endpoint === endpoint.href) return stored;
    const preset = this.preset(id, endpoint);
    const revision = (stored?.revision ?? 0) + 1;
    if (!preset) return { endpoint: endpoint.href, revision, tools: [] };
    const tools = Object.entries(preset.tools).map(([name, tool]): Tool => ({
      id: toolIdentifier(id, name),
      remoteName: name,
      description: tool.description,
      fingerprint: tool.fingerprint,
      supported: true,
      inputSchema: { type: "object", required: tool.required, properties: tool.properties },
      approval: {
        readOnly: true,
        allowedArguments: Object.keys(tool.properties).filter(
          (field) => !Object.hasOwn(preset.fixedArguments, field),
        ),
      },
    }));
    return { endpoint: endpoint.href, revision, tools };
  }

  private save(id: string, state: Server): void {
    this.store.settings.set(`mcp:${id}`, { ...state, revision: state.revision + 1 });
  }

  catalog(): McpCatalog {
    return {
      servers: [...this.endpoints].map(([id, endpoint]) => {
        const { revision, tools, enabled, status } = this.state(id, endpoint);
        const fixedArguments = this.preset(id, endpoint)?.fixedArguments;
        return {
          id,
          revision,
          enabled: enabled ?? true,
          status: status ?? "unchecked",
          tools: tools.map(({ fingerprint: _, approval, ...tool }) => ({
            ...tool,
            ...(fixedArguments ? { fixedArguments } : {}),
            approval: approval
              ? { readOnly: true, allowedArguments: approval.allowedArguments }
              : null,
          })),
        };
      }),
    };
  }

  setEnabled(id: string, input: { revision: number; enabled: boolean }): McpCatalog {
    const endpoint = this.endpoints.get(id);
    if (!endpoint) throw new HttpError(404, "MCP_SERVER_NOT_FOUND", "MCP 服务不存在");
    const state = this.state(id, endpoint);
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "MCP 工具目录已变化，请重新加载");
    this.save(id, { ...state, enabled: input.enabled });
    this.store.settings.audit("mcp.switched", { id, enabled: input.enabled });
    return this.catalog();
  }

  async refresh(id: string): Promise<McpCatalog> {
    const endpoint = this.endpoints.get(id);
    if (!endpoint) throw new HttpError(404, "MCP_SERVER_NOT_FOUND", "MCP 服务不存在");
    if (this.refreshing.has(id))
      throw new HttpError(409, "MCP_REFRESH_IN_PROGRESS", "该 MCP 服务正在刷新");
    this.refreshing.add(id);
    try {
      const remote = await discoverMcpTools(endpoint);
      const state = this.state(id, endpoint);
      const preset = this.preset(id, endpoint);
      const approvedNames = preset ? new Set(Object.keys(preset.tools)) : undefined;
      const tools = remote
        .filter(({ name }) => !approvedNames || approvedNames.has(name))
        .map((tool): Tool => {
          const digest = fingerprint(tool);
          const toolId = toolIdentifier(id, tool.name);
          const previous = state.tools.find((entry) => entry.id === toolId);
          const supported =
            tool.name.length <= 128 &&
            (tool.description?.length ?? 0) <= 1024 &&
            canImportMcpInput(tool.inputSchema) &&
            tool.annotations?.readOnlyHint !== false &&
            tool.annotations?.destructiveHint !== true;
          return {
            id: toolId,
            remoteName: tool.name.slice(0, 128),
            description: tool.description?.slice(0, 1024) ?? "",
            inputSchema: supported ? tool.inputSchema : {},
            supported,
            fingerprint: digest,
            approval: supported && previous?.fingerprint === digest ? previous.approval : null,
          };
        });
      this.save(id, { ...state, tools, status: "ok" });
      this.store.settings.audit("mcp.refresh", { id, count: tools.length });
      return this.catalog();
    } catch {
      this.save(id, { ...this.state(id, endpoint), status: "unavailable" });
      throw new HttpError(502, "MCP_DISCOVERY_FAILED", "MCP 工具发现失败，请检查服务和协议");
    } finally {
      this.refreshing.delete(id);
    }
  }

  review(toolId: string, input: McpReview): McpCatalog {
    for (const [id, endpoint] of this.endpoints) {
      const state = this.state(id, endpoint);
      const tool = state.tools.find((item) => item.id === toolId);
      if (!tool) continue;
      if (input.revision !== state.revision)
        throw new HttpError(409, "REVISION_CONFLICT", "MCP 工具目录已变化，请重新加载");
      if (input.approval) {
        if (!tool.supported)
          throw new HttpError(400, "MCP_APPROVAL_INVALID", "工具或 Agent 不支持此授权");
        try {
          projectMcpInput(
            tool.inputSchema,
            input.approval.allowedArguments,
            this.preset(id, endpoint)?.fixedArguments,
          );
        } catch {
          throw new HttpError(400, "MCP_ARGUMENTS_INVALID", "参数白名单必须包含全部必填字段");
        }
      }
      tool.approval = input.approval;
      this.save(id, state);
      this.store.settings.audit("mcp.review", { id, toolId, approval: input.approval });
      return this.catalog();
    }
    throw new HttpError(404, "MCP_TOOL_NOT_FOUND", "MCP 工具不存在");
  }

  tools(officialOnly = false): ToolCatalogEntry[] {
    return [...this.endpoints].flatMap(([id, endpoint]) => {
      const preset = this.preset(id, endpoint);
      if (officialOnly && !preset) return [];
      const server = this.state(id, endpoint);
      if (server.enabled === false) return [];
      return server.tools.flatMap((tool) => {
        const approval = tool.approval;
        if (!tool.supported || !approval) return [];
        const { modelSchema, parse, fixed } = projectMcpInput(
          tool.inputSchema,
          approval.allowedArguments,
          preset?.fixedArguments,
        );
        const contract = {
          name: tool.id,
          description: `MCP ${id}/${tool.remoteName}：${tool.description}`,
          requiredRole: "member",
          risk: "read",
          sideEffects: false,
          idempotent: false,
          scope: "conversation",
          timeoutMs: 10_000,
          category: preset ? "research" : "external",
          archiveResult: true,
          serverId: id,
          remoteName: tool.remoteName,
        } as const;
        const verifyApproval = () => {
          const state = this.state(id, endpoint);
          const active = state.tools.find((item) => item.id === tool.id);
          if (
            state.enabled === false ||
            active?.fingerprint !== tool.fingerprint ||
            JSON.stringify(active.approval) !== JSON.stringify(approval)
          )
            throw new ToolPolicyError("MCP 工具授权已变更");
          return { state, active };
        };
        return [
          {
            contract,
            inputSchema: modelSchema,
            assigned: true as const,
            bind: () => ({
              contract,
              inputSchema: modelSchema,
              parseInput: parse,
              handler: async (args, { signal }) => {
                verifyApproval();
                try {
                  const input = args as Record<string, unknown>;
                  const result = await invokeMcpTool(
                    endpoint,
                    tool.remoteName,
                    { ...input, ...fixed },
                    signal,
                    (remote) => {
                      const { state, active } = verifyApproval();
                      if (!remote || fingerprint(remote) !== tool.fingerprint) {
                        active.approval = null;
                        this.save(id, state);
                        this.store.settings.audit("mcp.changed", { id, toolId: tool.id });
                        throw new ToolPolicyError("MCP 工具已变化，请刷新后重新审核");
                      }
                    },
                  );
                  return preset
                    ? {
                        ...result,
                        sources: officialMcpEvidence(
                          preset,
                          result.text,
                          input.query ?? input.type_name,
                        ),
                      }
                    : result;
                } catch (error) {
                  if (error instanceof ToolPolicyError) throw error;
                  throw new Error("MCP 调用失败");
                }
              },
            }),
          },
        ];
      });
    });
  }
}
