import { resolve } from "node:path";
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
  sandboxHostExecDescription,
  sandboxHostExecInput,
  sandboxHostExecName,
  sandboxHostExecSchema,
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
  type SandboxRuntimeMode,
  type SandboxToolName,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  mode?: SandboxRuntimeMode;
  workspaceDir?: string;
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
    name: sandboxHostExecName,
    description: sandboxHostExecDescription,
    schema: sandboxHostExecSchema,
    parse: (input) => sandboxHostExecInput.parse(input),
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
    private readonly defaultWorkspaceDir = resolve(process.cwd(), ".data", "workspace"),
    private readonly dockerNamespace?: string,
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        mode: "host",
        workspaceDir: "",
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

  private resolveMode(state: State): SandboxRuntimeMode {
    return state.mode === "docker" ? "docker" : "host";
  }

  private resolveWorkspaceDir(state: State): string {
    const custom = state.workspaceDir?.trim();
    return custom ? resolve(custom) : this.defaultWorkspaceDir;
  }

  private options(state: State): SandboxOptions {
    return {
      mode: this.resolveMode(state),
      workspaceDir: this.resolveWorkspaceDir(state),
      image: state.image || "agent-platform-sandbox:alpine",
      containerName: this.dockerNamespace ?? CONTAINER_NAME,
      volumeName: this.dockerNamespace ?? VOLUME_NAME,
      cpus: state.cpus || "1",
      memoryMb: Math.min(4096, Math.max(256, state.memoryMb || 1024)),
      ...(state.proxyUrl.trim() ? { proxyUrl: state.proxyUrl.trim() } : {}),
      timeoutSeconds: Math.min(120, Math.max(5, state.timeoutSeconds || 30)),
    };
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    const mode = this.resolveMode(state);
    const workspaceDir = this.resolveWorkspaceDir(state);
    return {
      id: this.id,
      title: "代码工作区与沙箱（宿主机 Git / Docker 容器）",
      navLabel: "工作区沙箱",
      icon: "terminal",
      description:
        "默认使用宿主机工作目录与本机 git 拉取/分析 GitHub 仓库（免 Docker，支持结构化 diff/历史/拓扑/AST 检索），也可切换为 1C1G Alpine Docker 容器隔离。自由执行命令拆分为宿主 exec（sandbox_host_exec）与容器 exec（sandbox_exec），均仅限 owner。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status,
      statusSummary:
        state.statusSummary ??
        (mode === "host"
          ? `宿主机工作区 · ${workspaceDir}`
          : `容器模式 · ${state.image} · ${state.cpus}C / ${state.memoryMb}MB`),
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "boolean",
          key: "useDocker",
          label: "使用 Alpine Docker 容器模式（关闭则使用宿主机工作目录与本机 git）",
          description:
            "宿主机模式下 GitHub 仓库直接拉取到工作目录分析，无需 Docker；开启后结构化工具切到 Docker 容器 /workspace。",
          value: mode === "docker",
        },
        {
          kind: "text",
          key: "workspaceDir",
          label: "宿主机工作目录（可选）",
          description: "宿主机模式与宿主 exec 的根目录，留空默认使用平台数据目录下的 workspace。",
          placeholder: this.defaultWorkspaceDir,
          value: state.workspaceDir ?? "",
        },
        {
          kind: "text",
          key: "image",
          label: "Docker 沙箱镜像名（容器模式）",
          description:
            "可用 docker build -f docker/agent-sandbox.Dockerfile -t agent-platform-sandbox:alpine . 构建。",
          placeholder: "agent-platform-sandbox:alpine",
          value: state.image,
        },
        {
          kind: "text",
          key: "cpus",
          label: "容器 CPU 配额（核数）",
          placeholder: "1",
          value: state.cpus,
        },
        {
          kind: "number",
          key: "memoryMb",
          label: "容器内存上限（MB）",
          value: state.memoryMb,
          min: 256,
          max: 4096,
        },
        {
          kind: "text",
          key: "proxyUrl",
          label: "HTTP 代理（可选）",
          description: "可选代理地址；宿主机模式留空时自动沿用宿主机 git/环境变量代理。",
          placeholder: "http://127.0.0.1:7897",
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
      throw new HttpError(409, "REVISION_CONFLICT", "工作区沙箱配置已变化，请重新加载");
    state.enabled = input.enabled;
    if (input.values) {
      if (typeof input.values.useDocker === "boolean") {
        const nextMode: SandboxRuntimeMode = input.values.useDocker ? "docker" : "host";
        if (state.mode !== nextMode) {
          state.mode = nextMode;
          state.status = "unchecked";
          state.statusSummary = null;
        }
      }
      if (typeof input.values.workspaceDir === "string") {
        const nextDir = input.values.workspaceDir.trim();
        if ((state.workspaceDir ?? "") !== nextDir) {
          state.workspaceDir = nextDir;
          state.status = "unchecked";
          state.statusSummary = null;
        }
      }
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
      mode: this.resolveMode(state),
      workspaceDir: state.workspaceDir || "(default)",
      image: state.image,
      cpus: state.cpus,
      memoryMb: state.memoryMb,
    });
    return this.builtinView();
  }

  resetDefaults(): BuiltinMcpView {
    const existing = this.store.settings.get<State>(setting);
    if (!existing) return this.builtinView();
    const next: State = {
      revision: existing.revision + 1,
      enabled: existing.enabled,
      mode: "host",
      workspaceDir: "",
      image: "agent-platform-sandbox:alpine",
      cpus: "1",
      memoryMb: 1024,
      proxyUrl: "",
      timeoutSeconds: 30,
      status: "unchecked",
      statusSummary: null,
      checkedAt: null,
    };
    this.store.settings.set(setting, next);
    this.store.settings.audit("sandbox.mcp.defaults_reset", { enabled: next.enabled });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const health = await this.client.checkHealth(this.options(state));
    state.status = health.ready ? "ok" : "unavailable";
    state.statusSummary = health.summary;
    state.checkedAt = new Date().toISOString();
    this.store.settings.set(setting, state);
    return this.builtinView();
  }

  tools(): ToolCatalogEntry[] {
    const current = this.read();
    if (!current.enabled) return [];
    const defaultCommand =
      this.resolveMode(current) === "docker" ? sandboxExecName : sandboxHostExecName;
    const baseTimeoutMs = (Math.min(120, Math.max(5, current.timeoutSeconds)) + 15) * 1000;
    return toolSpecs.map((spec) => {
      const isPrTool = spec.name === sandboxGitPrName;
      const isHostExec = spec.name === sandboxHostExecName;
      const isDockerExec = spec.name === sandboxExecName;
      const isExecTool = isHostExec || isDockerExec;
      const isGitNetTool = isPrTool || spec.name === sandboxGitPrepareName;
      const contract = {
        name: spec.name,
        description: spec.description,
        capability: isPrTool
          ? "sandbox.git.pr"
          : isHostExec
            ? "sandbox.host_exec"
            : isDockerExec
              ? "sandbox.docker_exec"
              : "sandbox.exec",
        risk: (isPrTool || isExecTool ? "write" : "read") as "read" | "write",
        requiredRole: (isExecTool ? "owner" : isPrTool ? "admin" : "member") as
          "member" | "admin" | "owner",
        sideEffects: isPrTool || isExecTool,
        idempotent: spec.name === sandboxStatusName,
        scope: "conversation" as const,
        timeoutMs: isGitNetTool ? Math.max(baseTimeoutMs, 90_000) : baseTimeoutMs,
        category: "sandbox" as const,
      };
      return {
        contract,
        inputSchema: spec.schema,
        assigned: true,
        ...(spec.name === defaultCommand ? { defaultWorkspaceCommand: true as const } : {}),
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
            const result = await callSandboxMcp(
              this.client,
              options,
              spec.name,
              input,
              context.signal,
              context.conversationId,
            );
            if (spec.name !== sandboxStatusName) return result;
            if (!result || typeof result !== "object" || Array.isArray(result))
              throw new ToolPolicyError("沙箱状态响应无效");
            const tool = options.mode === "docker" ? sandboxExecName : sandboxHostExecName;
            return {
              ...result,
              commandExecution: {
                tool,
                role: context.role,
                requiredRole: "owner",
                authorized: context.role === "owner" && context.allowedTools.includes(tool),
              },
            };
          },
        }),
      };
    });
  }
}
