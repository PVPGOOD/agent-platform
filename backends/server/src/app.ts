import { InboundMedia } from "./inbound-media.js";
import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Transform } from "node:stream";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import { AgentPlatform, agentToolCatalog } from "@agent-platform/core";
import { PlatformStore } from "@agent-platform/store";
import { CredentialVault } from "./credentials.js";
import { ConfigurationService } from "./configuration.js";
import {
  BUILTIN_MOCK_CONNECTOR_ID,
  ConnectorManager,
  connectorHttpUrl,
} from "./connectors/manager.js";
import { registerRoutes } from "./http/routes.js";
import { AuthService, isPublicApiRoute, resolveClientIp } from "./auth.js";
import { SecurityWebhookService } from "./webhooks.js";
import { HttpError } from "./errors.js";
import { McpExtensions } from "./mcp.js";
import { SandboxMcpConfiguration } from "./sandbox-mcp.js";
import { BuiltinMcpRegistry } from "./builtin-mcp.js";
import { AgentMcp } from "./agent-mcp.js";
import { assertApiAccessConfig, projectRoot, type ServerConfig } from "./config.js";
import type { UpdateControl } from "./updates.js";
import { PlatformControls } from "./platform-controls.js";
import { SystemBroadcastService } from "./system-broadcast.js";
import { ModelPricingCatalog } from "./pricing-catalog.js";
import { KnowledgeRefresh } from "./knowledge-refresh.js";
import { officialMcpServers } from "./official-mcp.js";
import { ExtensionManager } from "./extensions/index.js";
import { HostProxyService } from "./host-proxy.js";

export async function createApplication(
  config: ServerConfig,
  deployment?: { updates: UpdateControl; trial: boolean },
  options?: {
    refreshKnowledge?: boolean;
    officialDocsMcp?: boolean;
    autoUpdateExtensions?: boolean;
    webhookFetch?: typeof fetch;
  },
) {
  assertApiAccessConfig(config.host, config.apiToken);
  if (Object.keys(config.mcpEndpoints ?? {}).length && !config.apiToken.trim())
    throw new Error("MCP_ENDPOINTS requires an API_TOKEN for tool approval");
  // Match client XHR upload timeout (180s) so large gzipped data imports do not abort with HTTP 408.
  const app = Fastify({ bodyLimit: 65_536, logger: false, requestTimeout: 180_000 });
  app.addHook("preParsing", async (request, _reply, payload) => {
    const pathname = (request.url.split("?")[0] ?? request.url).toLowerCase();
    const encoding = request.headers["content-encoding"];
    if (request.method !== "POST" || pathname !== "/api/v1/data/import" || encoding !== "gzip") {
      return payload;
    }
    const maxDecompressedBytes = 128 * 1024 * 1024;
    let total = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, callback) {
        total += chunk.byteLength;
        if (total > maxDecompressedBytes) {
          callback(
            new HttpError(
              413,
              "PAYLOAD_TOO_LARGE",
              "解压后的数据包超过 128 MiB 上限，请精简数据域。",
            ),
          );
          return;
        }
        callback(null, chunk);
      },
    });
    delete request.headers["content-length"];
    const gunzip = createGunzip();
    gunzip.on("error", () => {
      limiter.destroy(
        new HttpError(400, "INVALID_GZIP", "gzip 数据包解压失败，请检查文件是否损坏。"),
      );
    });
    payload.on("error", (err) => {
      limiter.destroy(err);
    });
    return payload.pipe(gunzip).pipe(limiter);
  });
  const store = new PlatformStore(config.databasePath);
  const hostProxy = new HostProxyService(store);
  hostProxy.apply();
  const webhooks = new SecurityWebhookService(store, {
    ...(options?.webhookFetch ? { fetchImpl: options.webhookFetch } : {}),
  });
  const auth = new AuthService(store, config, webhooks);
  const vault = new CredentialVault(config.keyPath);
  const configuration = new ConfigurationService(store, vault);
  let extensionsRef: ExtensionManager | undefined;
  const knowledgeRefresh = options?.refreshKnowledge
    ? new KnowledgeRefresh(store, () => extensionsRef?.knowledgeSources() ?? [])
    : undefined;
  let platform: AgentPlatform;
  const connector = new ConnectorManager(config, store, {
    event: (id, event, replay) => platform.receive(id, event, replay),
    replayComplete: (id) => platform.completeReplay(id),
    ready: async (id) => {
      await platform.flush(id);
      broadcasts.online(id);
    },
  });
  let inboundMediaRef: InboundMedia | undefined;
  let broadcastsRef: SystemBroadcastService | undefined;
  const readGitHubToken = () =>
    extensionsRef?.pluginAdapter("github")?.revealSecret("github.token") ?? undefined;
  const sandbox = new SandboxMcpConfiguration(
    store,
    undefined,
    (conversationKey) => {
      const sample = store.archive.messages(conversationKey).at(-1);
      if (!sample) return undefined;
      const endpoint = connector.endpoint(sample.connectorId);
      const isBuiltinMock =
        !endpoint &&
        sample.connectorId === BUILTIN_MOCK_CONNECTOR_ID &&
        connector.hasBuiltinMock() &&
        Boolean(inboundMediaRef);
      if (!endpoint && !isBuiltinMock) return undefined;
      const publicBasePath = `/api/v1/media/${encodeURIComponent(sample.connectorId)}/`;
      const sendMedia = async (
        _: string,
        media: {
          mediaId: string;
          url?: string;
          fileName: string;
          mimeType: string;
          size: number;
          kind: "file" | "image" | "audio" | "video";
        },
      ) => {
        const res = await connector.send(sample.connectorId, {
          v: 1,
          kind: "action",
          id: crypto.randomUUID(),
          ts: new Date().toISOString(),
          payload: {
            type: "message.send",
            conversation: sample.message.conversation,
            segments: [
              {
                type: "media",
                kind: media.kind,
                mediaId: media.mediaId,
                ...(media.url ? { url: media.url } : {}),
                fileName: media.fileName,
                mimeType: media.mimeType,
                size: media.size,
              },
            ],
          },
        });
        return { sent: true, messageId: res.messageId };
      };
      if (isBuiltinMock) {
        return {
          baseUrl: "",
          token: "",
          publicBasePath,
          uploadMedia: async ({ bytes, fileName, mimeType, kind }) => {
            const saved = await inboundMediaRef!.saveLocal(sample.connectorId, bytes, mimeType);
            return {
              mediaId: saved.mediaId,
              fileName,
              mimeType: saved.mimeType,
              size: saved.size,
              kind,
            };
          },
          sendMedia,
        };
      }
      return {
        baseUrl: connectorHttpUrl(endpoint!).href,
        token: endpoint!.token,
        publicBasePath,
        sendMedia,
      };
    },
    () => ({
      token: readGitHubToken(),
      createPullRequest: async (input, signal) => {
        const plugin = extensionsRef?.pluginAdapter("github");
        if (!plugin) {
          throw new Error("未加载 GitHub 扩展插件，无法创建 PR");
        }
        const res = await plugin.getPlugin().invoke("github_create_pull_request", input, {
          ...(signal ? { signal } : {}),
        });
        const data = res.data as
          | { number: number; title: string; htmlUrl: string; draft: boolean; state: string }
          | undefined;
        if (!data?.htmlUrl) throw new Error(res.text ?? "创建 GitHub PR 失败");
        return data;
      },
    }),
    config.databasePath && config.databasePath !== ":memory:"
      ? resolve(dirname(config.databasePath), "workspace")
      : resolve(projectRoot, ".data", "workspace"),
    config.sandboxDockerNamespace,
    () => hostProxy.effectiveProxyUrl(),
  );
  const inboundMedia = new InboundMedia(
    resolve(
      dirname(config.databasePath === ":memory:" ? config.keyPath : config.databasePath),
      "workbench-media",
    ),
    sandbox,
    connector,
  );
  inboundMediaRef = inboundMedia;
  const builtinMcps = new BuiltinMcpRegistry().register(sandbox);
  const mcp = new McpExtensions(
    store,
    config.mcpEndpoints ?? {},
    options?.officialDocsMcp ? officialMcpServers : undefined,
  );
  const extensions = new ExtensionManager(store, mcp, {
    dataDir:
      config.databasePath && config.databasePath !== ":memory:"
        ? dirname(config.databasePath)
        : dirname(config.keyPath),
    ...(config.build?.version ? { platformVersion: config.build.version } : {}),
    ...(config.extensionsRepo ? { defaultRepo: config.extensionsRepo } : {}),
    ...(config.extensionsPublicKey ? { defaultPublicKey: config.extensionsPublicKey } : {}),
    ...(config.extensionsAutoCheck !== undefined
      ? { defaultAutoCheck: config.extensionsAutoCheck }
      : {}),
    ...(config.extensionsSkillsDir ? { localSkillsDir: config.extensionsSkillsDir } : {}),
    ...(config.extensionsMcpCatalog ? { localMcpCatalog: config.extensionsMcpCatalog } : {}),
    officialDocsMcp: Boolean(options?.officialDocsMcp),
    builtinRegistry: builtinMcps,
    vault,
    isIdle: () => platform.isIdle(),
    onPackUpdated: ({ pack, version, previousVersion }) => {
      broadcastsRef?.notifyContext(
        pack === "skills" ? "skills.changed" : "mcp.changed",
        pack === "skills" ? "Skills 扩展已更新" : "MCP 扩展已更新",
        `${pack} 扩展包已热更新：${previousVersion ?? "无"} → ${version}。`,
        { scope: "all_groups" },
        { pack, version, previousVersion },
      );
    },
  });
  extensionsRef = extensions;
  extensions.loadInstalledOverlays();
  await extensions.reloadMcpPlugins();
  const agentMcp = new AgentMcp(store, mcp, builtinMcps);
  store.groups.seedUpdateNoticeDefaults(config.updateNoticeGroups ?? []);
  const regressionDir =
    config.databasePath && config.databasePath !== ":memory:"
      ? resolve(dirname(config.databasePath), "regression")
      : undefined;
  const broadcasts = new SystemBroadcastService(
    store,
    configuration,
    connector,
    deployment?.updates,
  );
  broadcastsRef = broadcasts;
  const pricing = new ModelPricingCatalog(store);
  const controls = new PlatformControls(
    store,
    configuration,
    () => connector.statuses(),
    config.build,
    deployment?.updates,
    {
      isCompacting: (conversationKey) => platform.isCompacting(conversationKey),
      compact: (conversationKey, currentMessageId, signal, options) =>
        platform.compactConversation(conversationKey, currentMessageId, signal, options),
    },
    {
      mcp,
      builtinMcps,
      agentMcp,
      broadcasts,
      pricing,
      regressionDir,
    },
  );
  const tools: typeof agentToolCatalog = (id) => [
    ...agentToolCatalog(id),
    ...controls.tools(id),
    ...agentMcp.tools(id),
  ];
  platform = new AgentPlatform(
    store,
    () => configuration.router(),
    connector,
    "bot",
    () => configuration.agent(),
    tools,
    (definition) => configuration.agent(definition),
    () => configuration.guardEnabled(),
    (id, seg, signal) => inboundMedia.resolve(id, seg, signal),
    (archived, run) => controls.command(archived, run),
    (conversationKey) => broadcasts.contextEventsFor(conversationKey),
    ({ conversationKey, manual, compactedMessages, summaries }) => {
      broadcasts.notifyContext(
        "context.compacted",
        manual ? "会话已手动压缩" : "会话已自动压缩",
        compactedMessages !== undefined
          ? `已压缩 ${compactedMessages} 条旧消息并沉淀 ${summaries ?? 0} 条滚动摘要（原始归档保留可查）。`
          : "早期消息已按静默段压缩为滚动摘要（纯噪音段自动跳过，原始归档保留可查）。",
        { scope: "groups", conversationKeys: [conversationKey] },
        { manual, compactedMessages, summaries },
      );
    },
  );
  platform.setIngestPausedCheck((connectorId, conversationKey) => {
    const paused = store.settings.get<{ conversations?: string[]; connectors?: string[] }>(
      "ingest.paused",
    );
    if (!paused) return false;
    return Boolean(
      paused.connectors?.includes(connectorId) || paused.conversations?.includes(conversationKey),
    );
  });
  configuration.onMainModelSwitch = (event) => {
    broadcasts.notifyContext(
      "model.switched",
      "主对话模型已切换",
      `主模型已由 ${event.fromModelId} 切换为 ${event.toModelId}（已按策略调度上下文衔接压缩）。`,
      { scope: "all_groups" },
      { fromModelId: event.fromModelId, toModelId: event.toModelId },
    );
    platform.compactForModelSwitch(event.previousRouter, {
      fromModelId: event.fromModelId,
      toModelId: event.toModelId,
    });
  };
  let serving = !deployment?.trial;
  app.addHook("onRequest", async (request) => {
    if (!serving) throw new HttpError(503, "STARTING", "平台正在启动");
  });
  // Pyramid top: single unified authentication, origin, security header & audit guard for all /api/* routes.
  app.addHook("onRequest", async (request, reply) => {
    const rawPathname = request.url.split("?")[0] ?? request.url;
    const pathname = rawPathname.toLowerCase();
    if (!pathname.startsWith("/api/")) return;
    request.requestStartMs = performance.now();
    reply.header("Cache-Control", "no-store");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    let hostname: string;
    try {
      hostname = new URL(`http://${request.headers.host ?? "invalid"}`).hostname;
    } catch {
      throw new HttpError(403, "INVALID_HOST", "Host not allowed");
    }
    if (!auth.isHostAllowed(hostname)) throw new HttpError(403, "INVALID_HOST", "Host not allowed");
    if (request.headers.origin) {
      let origin: URL;
      try {
        origin = new URL(request.headers.origin);
      } catch {
        throw new HttpError(403, "INVALID_ORIGIN", "Origin not allowed");
      }
      if (!auth.isOriginAllowed(origin))
        throw new HttpError(403, "INVALID_ORIGIN", "Origin not allowed");
    }
    const principal = await auth.authenticate(request);
    request.authPrincipal = principal;
    if (!isPublicApiRoute(request.method, pathname) && !principal) {
      webhooks.recordUnauthorizedAccess({
        ip: resolveClientIp(request, auth.shouldTrustProxyHeaders()),
        userAgent: String(request.headers["user-agent"] ?? ""),
        method: request.method,
        path: rawPathname,
      });
      throw new HttpError(401, "UNAUTHORIZED", "请先登录后再访问");
    }
  });
  const noisyPollRoutes = new Set(["/api/v1/health", "/api/v1/data/status", "/api/v1/updates"]);
  app.addHook("onResponse", async (request, reply) => {
    const rawPathname = request.url.split("?")[0] ?? request.url;
    if (!rawPathname.toLowerCase().startsWith("/api/")) return;
    const route = request.routeOptions?.url || rawPathname;
    // Skip high-frequency successful polling endpoints so audit_api_requests stays lean.
    if (request.method === "GET" && reply.statusCode < 400 && noisyPollRoutes.has(route)) return;
    const durationMs =
      request.requestStartMs !== undefined ? performance.now() - request.requestStartMs : 0;
    const principal = request.authPrincipal;
    try {
      store.audit.recordRequest({
        method: request.method,
        path: rawPathname,
        route,
        statusCode: reply.statusCode,
        durationMs,
        ip: resolveClientIp(request, auth.shouldTrustProxyHeaders()),
        userAgent: String(request.headers["user-agent"] ?? ""),
        authMethod: principal?.method ?? "anonymous",
        actor: principal?.user?.email ?? "",
      });
    } catch {
      // Never break HTTP responses if audit recording fails.
    }
  });
  app.setErrorHandler((error, request, reply) => {
    if (
      error instanceof z.ZodError &&
      error.issues.some((issue) => issue.code === "too_big" && issue.path.at(-1) === "dataBase64")
    )
      return reply.code(413).send({
        error: {
          code: "MEDIA_TOO_LARGE",
          message: "单个附件不能超过 100 MB",
          requestId: request.id,
        },
      });
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        error: {
          code: "VALIDATION_ERROR",
          message: "请求参数不合法",
          requestId: request.id,
          fieldErrors: z.flattenError(error).fieldErrors,
        },
      });
    if (error instanceof HttpError)
      return reply
        .code(error.status)
        .send({ error: { code: error.code, message: error.message, requestId: request.id } });
    const status =
      typeof error === "object" &&
      error !== null &&
      "statusCode" in error &&
      typeof error.statusCode === "number" &&
      error.statusCode < 500
        ? error.statusCode
        : 500;
    return reply.code(status).send({
      error: {
        code: status === 500 ? "INTERNAL_ERROR" : "BAD_REQUEST",
        message:
          status === 500
            ? "服务端处理失败，请查看运行状态"
            : status === 413 && request.routeOptions.url === "/api/v1/simulator/messages"
              ? "附件合计超过 100 MB，请减少附件后重试"
              : "请求不合法",
        requestId: request.id,
      },
    });
  });
  registerRoutes(app, {
    auth,
    webhooks,
    inboundMedia,
    store,
    platform,
    build: config.build,
    configuration,
    connector,
    tools,
    mcp,
    sandbox,
    apiAuthenticated: true,
    builtinMcps,
    agentMcp,
    extensions,
    updates: deployment?.updates,
    broadcasts,
    hostProxy,
    pricing,
    regressionDir,
    vault,
    requestRestart: () => {
      if (deployment?.updates && process.connected && process.send) {
        setTimeout(() => {
          process.send?.({ type: "restart-platform" }, () => {});
        }, 150).unref?.();
        return "managed";
      }
      setTimeout(() => {
        process.emit("SIGTERM");
      }, 150).unref?.();
      return "process";
    },
  });
  const consoleDist = resolve(projectRoot, "frontends/console/dist");
  if (existsSync(consoleDist))
    await app.register(fastifyStatic, {
      root: consoleDist,
      setHeaders(response, path) {
        if (path.endsWith(".html")) response.setHeader("Cache-Control", "no-cache");
      },
    });
  app.setNotFoundHandler((request, reply) => {
    if (
      !request.url.toLowerCase().startsWith("/api/") &&
      existsSync(consoleDist) &&
      !request.url.includes(".")
    )
      return reply.sendFile("index.html");
    return reply
      .code(404)
      .send({ error: { code: "NOT_FOUND", message: "接口不存在", requestId: request.id } });
  });
  app.addHook("onReady", async () => {
    platform.recover();
    pricing.ensureFreshInBackground();
    if (serving) {
      if (options?.autoUpdateExtensions) {
        await extensions.bootstrapInitialPacks();
      }
      knowledgeRefresh?.start();
      if (options?.autoUpdateExtensions) extensions.startAutoUpdate();
      platform.resumePendingMemory();
      connector.start();
    }
  });
  app.addHook("onClose", async () => {
    extensions.stopAutoUpdate();
    sandbox.terminals.stop();
    connector.stop();
    await knowledgeRefresh?.stop();
    await broadcasts.stop();
    await webhooks.flush();
    await platform.stop();
    await hostProxy.close();
    store.close();
  });
  return {
    app,
    platform,
    store,
    connector,
    configuration,
    broadcasts,
    async readyForUpdate() {
      if (!platform.isIdle()) return false;
      if (serving && deployment && !(await broadcasts.readyForUpdate())) return false;
      return platform.isIdle();
    },
    activate(version: string, activateOptions?: { rollback?: boolean; build?: string }) {
      if (serving) return;
      serving = true;
      knowledgeRefresh?.start();
      if (options?.autoUpdateExtensions) extensions.startAutoUpdate();
      platform.resumePendingMemory();
      if (!activateOptions?.rollback) broadcasts.activate(version, activateOptions?.build);
      connector.start();
    },
  };
}
