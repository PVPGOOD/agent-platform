import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  callSandboxMcp,
  DockerSandboxClient,
  sandboxCodeInspectDescription,
  sandboxCodeInspectInput,
  sandboxCodeInspectName,
  sandboxCodeInspectSchema,
  sandboxExecDescription,
  sandboxExecInput,
  sandboxExecName,
  sandboxExecSchema,
  sandboxExportFileDescription,
  sandboxExportFileInput,
  sandboxExportFileName,
  sandboxExportFileSchema,
  sandboxGitInsightsDescription,
  sandboxGitInsightsInput,
  sandboxGitInsightsName,
  sandboxGitInsightsSchema,
  sandboxGitPrepareDescription,
  sandboxGitPrepareInput,
  sandboxGitPrepareName,
  sandboxGitPrepareSchema,
  sandboxGitPrDescription,
  sandboxGitPrInput,
  sandboxGitPrName,
  sandboxGitPrSchema,
  sandboxImportFileDescription,
  sandboxImportFileInput,
  sandboxImportFileName,
  sandboxImportFileSchema,
  sandboxPatchFileDescription,
  sandboxPatchFileInput,
  sandboxPatchFileName,
  sandboxPatchFileSchema,
  sandboxReadFileDescription,
  sandboxReadFileInput,
  sandboxReadFileName,
  sandboxReadFileSchema,
  sandboxRepoTopologyDescription,
  sandboxRepoTopologyInput,
  sandboxRepoTopologyName,
  sandboxRepoTopologySchema,
  sandboxStatusDescription,
  sandboxStatusInput,
  sandboxStatusName,
  sandboxStatusSchema,
  sandboxWriteFileDescription,
  sandboxWriteFileInput,
  sandboxWriteFileName,
  sandboxWriteFileSchema,
  ToolPolicyError,
  type SandboxGitBridge,
  type SandboxMediaBridge,
  type SandboxOptions,
  type SandboxToolName,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  image: string;
  cpus: string;
  memoryMb: number;
  proxyUrl: string;
  timeoutSeconds: number;
  status: BuiltinMcpView["status"];
  statusSummary: string | null;
  checkedAt: string | null;
};

const setting = "builtin-sandbox:configuration";
const CONTAINER_NAME = "agent-platform-sandbox";
const VOLUME_NAME = "agent-platform-sandbox-workspace";

const toolSpecs: readonly {
  name: SandboxToolName;
  description: string;
  schema: Record<string, unknown>;
  parse: (input: unknown) => unknown;
}[] = [
  {
    name: sandboxExecName,
    description: sandboxExecDescription,
    schema: sandboxExecSchema,
    parse: (input) => sandboxExecInput.parse(input),
  },
  {
    name: sandboxStatusName,
    description: sandboxStatusDescription,
    schema: sandboxStatusSchema,
    parse: (input) => sandboxStatusInput.parse(input),
  },
  {
    name: sandboxReadFileName,
    description: sandboxReadFileDescription,
    schema: sandboxReadFileSchema,
    parse: (input) => sandboxReadFileInput.parse(input),
  },
  {
    name: sandboxWriteFileName,
    description: sandboxWriteFileDescription,
    schema: sandboxWriteFileSchema,
    parse: (input) => sandboxWriteFileInput.parse(input),
  },
  {
    name: sandboxPatchFileName,
    description: sandboxPatchFileDescription,
    schema: sandboxPatchFileSchema,
    parse: (input) => sandboxPatchFileInput.parse(input),
  },
  {
    name: sandboxImportFileName,
    description: sandboxImportFileDescription,
    schema: sandboxImportFileSchema,
    parse: (input) => sandboxImportFileInput.parse(input),
  },
  {
    name: sandboxExportFileName,
    description: sandboxExportFileDescription,
    schema: sandboxExportFileSchema,
    parse: (input) => sandboxExportFileInput.parse(input),
  },
  {
    name: sandboxRepoTopologyName,
    description: sandboxRepoTopologyDescription,
    schema: sandboxRepoTopologySchema,
    parse: (input) => sandboxRepoTopologyInput.parse(input),
  },
  {
    name: sandboxCodeInspectName,
    description: sandboxCodeInspectDescription,
    schema: sandboxCodeInspectSchema,
    parse: (input) => sandboxCodeInspectInput.parse(input),
  },
  {
    name: sandboxGitInsightsName,
    description: sandboxGitInsightsDescription,
    schema: sandboxGitInsightsSchema,
    parse: (input) => sandboxGitInsightsInput.parse(input),
  },
  {
    name: sandboxGitPrepareName,
    description: sandboxGitPrepareDescription,
    schema: sandboxGitPrepareSchema,
    parse: (input) => sandboxGitPrepareInput.parse(input),
  },
  {
    name: sandboxGitPrName,
    description: sandboxGitPrDescription,
    schema: sandboxGitPrSchema,
    parse: (input) => sandboxGitPrInput.parse(input),
  },
];

export class SandboxMcpConfiguration implements BuiltinMcpPlugin {
  readonly id = "sandbox";

  constructor(
    private readonly store: PlatformStore,
    private readonly client = new DockerSandboxClient(),
    private readonly resolveMedia?: (conversationKey: string) => SandboxMediaBridge | undefined,
    private readonly resolveGit?: () => SandboxGitBridge | undefined,
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        image: "agent-platform-sandbox:alpine",
        cpus: "1",
        memoryMb: 1024,
        proxyUrl: "",
        timeoutSeconds: 30,
        status: "unchecked",
        statusSummary: null,
        checkedAt: null,
      }
    );
  }

  private options(state: State): SandboxOptions {
    return {
      image: state.image || "agent-platform-sandbox:alpine",
      containerName: CONTAINER_NAME,
      volumeName: VOLUME_NAME,
      cpus: state.cpus || "1",
      memoryMb: Math.min(4096, Math.max(256, state.memoryMb || 1024)),
      ...(state.proxyUrl.trim() ? { proxyUrl: state.proxyUrl.trim() } : {}),
      timeoutSeconds: Math.min(120, Math.max(5, state.timeoutSeconds || 30)),
    };
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    return {
      id: this.id,
      title: "Alpine 容器沙箱（1C1G 隔离工作区）",
      navLabel: "容器沙箱",
      icon: "terminal",
      description:
        "为 Agent 分配独立的 Alpine Linux 容器（默认 1 核 1G，非 root，无宿主机目录挂载，独立持久化卷 /workspace），便于 git clone、全仓检索与代码架构分析。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status,
      statusSummary: state.statusSummary ?? `${state.image} · ${state.cpus}C / ${state.memoryMb}MB`,
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "text",
          key: "image",
          label: "沙箱镜像名",
          description:
            "可用 docker build -f docker/agent-sandbox.Dockerfile -t agent-platform-sandbox:alpine . 构建。",
          placeholder: "agent-platform-sandbox:alpine",
          value: state.image,
        },
        {
          kind: "text",
          key: "cpus",
          label: "CPU 配额（核数）",
          placeholder: "1",
          value: state.cpus,
        },
        {
          kind: "number",
          key: "memoryMb",
          label: "内存上限（MB）",
          value: state.memoryMb,
          min: 256,
          max: 4096,
        },
        {
          kind: "text",
          key: "proxyUrl",
          label: "容器内 HTTP 代理（可选）",
          description: "例如 http://host.docker.internal:7897，用于容器内加速 git clone。",
          placeholder: "http://host.docker.internal:7897",
          value: state.proxyUrl,
        },
        {
          kind: "number",
          key: "timeoutSeconds",
          label: "单条命令默认超时（秒）",
          value: state.timeoutSeconds,
          min: 5,
          max: 120,
        },
      ],
      toolsets: [],
      tools: toolSpecs.map(({ name, description }) => ({ name, description })),
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "容器沙箱配置已变化，请重新加载");
    state.enabled = input.enabled;
    if (input.values) {
      if (typeof input.values.image === "string" && input.values.image.trim()) {
        state.image = input.values.image.trim();
        state.status = "unchecked";
      }
      if (
        typeof input.values.cpus === "string" &&
        /^\d+(?:\.\d+)?$/.test(input.values.cpus.trim())
      ) {
        state.cpus = input.values.cpus.trim();
      }
      if (typeof input.values.memoryMb === "number" && Number.isFinite(input.values.memoryMb)) {
        state.memoryMb = Math.min(4096, Math.max(256, Math.round(input.values.memoryMb)));
      }
      if (typeof input.values.proxyUrl === "string") {
        state.proxyUrl = input.values.proxyUrl.trim();
      }
      if (
        typeof input.values.timeoutSeconds === "number" &&
        Number.isFinite(input.values.timeoutSeconds)
      ) {
        state.timeoutSeconds = Math.min(120, Math.max(5, Math.round(input.values.timeoutSeconds)));
      }
    }
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("sandbox.mcp.updated", {
      enabled: state.enabled,
      image: state.image,
      cpus: state.cpus,
      memoryMb: state.memoryMb,
    });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const health = await this.client.checkHealth(this.options(state));
    state.status = health.dockerReady && health.imagePresent ? "ok" : "unavailable";
    state.statusSummary = health.summary;
    state.checkedAt = new Date().toISOString();
    this.store.settings.set(setting, state);
    return this.builtinView();
  }

  tools(): ToolCatalogEntry[] {
    const current = this.read();
    if (!current.enabled) return [];
    const baseTimeoutMs = (Math.min(120, Math.max(5, current.timeoutSeconds)) + 15) * 1000;
    return toolSpecs.map((spec) => {
      const isPrTool = spec.name === sandboxGitPrName;
      const isGitNetTool = isPrTool || spec.name === sandboxGitPrepareName;
      const contract = {
        name: spec.name,
        description: spec.description,
        capability: isPrTool ? "sandbox.git.pr" : "sandbox.exec",
        risk: (isPrTool ? "write" : "read") as "read" | "write",
        requiredRole: (isPrTool ? "admin" : "member") as "member" | "admin",
        sideEffects: isPrTool,
        idempotent: spec.name === sandboxStatusName,
        scope: "conversation" as const,
        timeoutMs: isGitNetTool ? Math.max(baseTimeoutMs, 90_000) : baseTimeoutMs,
        category: "sandbox" as const,
      };
      return {
        contract,
        inputSchema: spec.schema,
        assigned: true,
        bind: () => ({
          contract,
          inputSchema: spec.schema,
          parseInput: spec.parse,
          handler: async (input, context) => {
            const state = this.read();
            if (!state.enabled) throw new ToolPolicyError("容器沙箱已禁用");
            const options = this.options(state);
            if (spec.name === sandboxImportFileName || spec.name === sandboxExportFileName) {
              const media = this.resolveMedia?.(context.conversationId);
              if (media) options.media = media;
            }
            if (isGitNetTool) {
              const git = this.resolveGit?.();
              if (git) options.git = git;
            }
            return callSandboxMcp(
              this.client,
              options,
              spec.name,
              input,
              context.signal,
              context.conversationId,
            );
          },
        }),
      };
    });
  }
}
