import type { BuiltinMcpPatch, BuiltinMcpView } from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import {
  BUILTIN_INFO_FEEDS,
  callInfoFeedsMcp,
  infoDigestDescription,
  infoDigestInput,
  infoDigestName,
  infoDigestSchema,
  InfoFeedsClient,
  infoFeedToolsetIds,
  infoSearchDescription,
  infoSearchInput,
  infoSearchName,
  infoSearchSchema,
  wikiLookupDescription,
  wikiLookupInput,
  wikiLookupName,
  wikiLookupSchema,
  ToolPolicyError,
  type InfoFeedsOptions,
  type InfoFeedToolName,
  type InfoFeedToolsetId,
  type ToolCatalogEntry,
} from "@agent-platform/tools";
import type { BuiltinMcpPlugin } from "./builtin-mcp.js";
import { HttpError } from "./errors.js";

type State = {
  revision: number;
  enabled: boolean;
  toolsets: Record<InfoFeedToolsetId, boolean>;
  customRssUrls: string;
  cacheTtlSeconds: number;
  status: BuiltinMcpView["status"];
  statusSummary: string | null;
  checkedAt: string | null;
};

const setting = "builtin-info-feeds:configuration";

const toolsetLabels: Record<InfoFeedToolsetId, string> = {
  daily_digests: "每日科技与 AI 日报（TLDR AI/Tech / MIT TR / TechCrunch / Ars / 阮一峰周刊）",
  community: "科技与开源社区（Hacker News / Lobsters / 9to5Linux / Phoronix / LWN）",
  ai_blogs: "AI 官方技术博客（OpenAI / Anthropic / Google DeepMind & AI / Hugging Face）",
  papers: "AI 论文与前沿（Hugging Face Daily Papers / arXiv AI+ML+NLP）",
  engineering_blogs: "工程技术博客（Simon Willison / Cloudflare / GitHub / .NET / Rust / Vercel）",
  security:
    "CVE 与安全情报（CISA KEV / GitHub Security Advisories / CISA 公告 / BleepingComputer / THN）",
  world_news:
    "国际与全球要闻（BBC World / CNA 亚洲新闻台 / Al Jazeera / Guardian / NHK / 德国之声中文）",
};

const toolSpecs: readonly {
  name: InfoFeedToolName;
  description: string;
  schema: Record<string, unknown>;
  parse: (input: unknown) => unknown;
}[] = [
  {
    name: infoDigestName,
    description: infoDigestDescription,
    schema: infoDigestSchema,
    parse: (input) => infoDigestInput.parse(input),
  },
  {
    name: infoSearchName,
    description: infoSearchDescription,
    schema: infoSearchSchema,
    parse: (input) => infoSearchInput.parse(input),
  },
  {
    name: wikiLookupName,
    description: wikiLookupDescription,
    schema: wikiLookupSchema,
    parse: (input) => wikiLookupInput.parse(input),
  },
];

function parseCustomUrls(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((line) => line.trim())
    .filter((line) => /^https:\/\//i.test(line))
    .slice(0, 12);
}

export class InfoFeedsMcpConfiguration implements BuiltinMcpPlugin {
  readonly id = "info-feeds";

  constructor(
    private readonly store: PlatformStore,
    private readonly client = new InfoFeedsClient(),
  ) {}

  private read(): State {
    return (
      this.store.settings.get<State>(setting) ?? {
        revision: 1,
        enabled: false,
        toolsets: {
          daily_digests: true,
          community: true,
          ai_blogs: true,
          papers: true,
          engineering_blogs: true,
          security: true,
          world_news: true,
        },
        customRssUrls: "",
        cacheTtlSeconds: 600,
        status: "unchecked",
        statusSummary: null,
        checkedAt: null,
      }
    );
  }

  private options(state: State): InfoFeedsOptions {
    const enabledToolsets = infoFeedToolsetIds.filter((id) => state.toolsets[id] !== false);
    return {
      enabledToolsets,
      customRssUrls: parseCustomUrls(state.customRssUrls),
      cacheTtlSeconds: Math.min(3600, Math.max(60, state.cacheTtlSeconds || 600)),
    };
  }

  builtinView(): BuiltinMcpView {
    const state = this.read();
    const enabledSet = new Set(infoFeedToolsetIds.filter((id) => state.toolsets[id] !== false));
    const activeCount =
      BUILTIN_INFO_FEEDS.filter((f) => enabledSet.has(f.toolset)).length +
      parseCustomUrls(state.customRssUrls).length;
    return {
      id: this.id,
      title: "科技、AI 资讯与维基百科资料库（内置只读）",
      navLabel: "资讯资料库",
      icon: "search",
      description:
        "免 API Key 聚合 Hacker News、Lobsters、Hugging Face Daily Papers、arXiv、OpenAI / Anthropic / Google DeepMind & AI / Hugging Face / Cloudflare / Simon Willison / .NET 官方博客、中英文维基百科词条查询及自定义 RSS 订阅。",
      revision: state.revision,
      enabled: state.enabled,
      supportsCheck: true,
      status: state.status,
      statusSummary: state.statusSummary ?? `已选 ${activeCount} 个公开资讯源`,
      checkedAt: state.checkedAt,
      fields: [
        {
          kind: "text",
          key: "customRssUrls",
          label: "自定义 RSS / Atom 订阅链接（可选，逗号分隔）",
          description: "仅允许公开 https:// RSS/Atom 链接，最多 12 条，内置 SSRF 防护。",
          placeholder: "https://example.com/feed.xml",
          value: state.customRssUrls,
        },
        {
          kind: "number",
          key: "cacheTtlSeconds",
          label: "资讯缓存时长（秒）",
          description: "默认 600 秒（10 分钟），降低重复抓取开销。",
          value: state.cacheTtlSeconds,
          min: 60,
          max: 3600,
        },
      ],
      toolsets: infoFeedToolsetIds.map((id) => ({
        id,
        label: toolsetLabels[id],
        enabled: state.toolsets[id] !== false,
      })),
      tools: toolSpecs.map((spec) => ({
        name: spec.name,
        description: spec.description,
      })),
    };
  }

  patchBuiltin(input: BuiltinMcpPatch): BuiltinMcpView {
    const state = this.read();
    if (state.revision !== input.revision)
      throw new HttpError(409, "REVISION_CONFLICT", "资讯资料库配置已变化，请重新加载");
    state.enabled = input.enabled;
    if (input.toolsets) {
      const enabledIds = new Set(input.toolsets);
      for (const id of infoFeedToolsetIds) {
        state.toolsets[id] = enabledIds.has(id);
      }
    }
    if (input.values) {
      if (typeof input.values.customRssUrls === "string") {
        state.customRssUrls = input.values.customRssUrls.trim().slice(0, 2000);
      }
      if (typeof input.values.cacheTtlSeconds === "number") {
        state.cacheTtlSeconds = Math.min(
          3600,
          Math.max(60, Math.round(input.values.cacheTtlSeconds)),
        );
      }
    }
    state.revision++;
    this.store.settings.set(setting, state);
    this.store.settings.audit("builtin_mcp.updated", { id: this.id, enabled: state.enabled });
    return this.builtinView();
  }

  resetDefaults(): BuiltinMcpView {
    const existing = this.store.settings.get<State>(setting);
    if (!existing) return this.builtinView();
    const next: State = {
      revision: existing.revision + 1,
      enabled: existing.enabled,
      toolsets: {
        daily_digests: true,
        community: true,
        ai_blogs: true,
        papers: true,
        engineering_blogs: true,
        security: true,
        world_news: true,
      },
      customRssUrls: "",
      cacheTtlSeconds: 600,
      status: "unchecked",
      statusSummary: null,
      checkedAt: null,
    };
    this.store.settings.set(setting, next);
    this.store.settings.audit("builtin_mcp.defaults_reset", {
      id: this.id,
      enabled: next.enabled,
    });
    return this.builtinView();
  }

  async checkBuiltin(): Promise<BuiltinMcpView> {
    const state = this.read();
    const health = await this.client.checkHealth(this.options(state));
    state.status = health.ok ? "ok" : "unavailable";
    state.statusSummary = health.summary;
    state.checkedAt = new Date().toISOString();
    this.store.settings.set(setting, state);
    return this.builtinView();
  }

  async preview(params?: {
    category?:
      | "all"
      | "daily_digests"
      | "ai"
      | "engineering"
      | "papers"
      | "official_blogs"
      | "security"
      | "world";
    timeRange?: "24h" | "7d" | "30d";
    refresh?: boolean;
  }) {
    const state = this.read();
    const opts = this.options(state);
    const category = params?.category ?? "all";
    const timeRange = params?.timeRange ?? "7d";
    const digest = state.enabled
      ? await this.client.digest(
          {
            category,
            timeRange,
            limit: 24,
            refresh: params?.refresh ?? false,
          },
          opts,
        )
      : {
          retrievedAt: new Date().toISOString(),
          totalCollected: 0,
          sourceStatus: {} as Record<string, string>,
          items: [],
        };
    return {
      enabled: state.enabled,
      retrievedAt: digest.retrievedAt,
      totalCollected: digest.totalCollected,
      sourceStatus: digest.sourceStatus,
      sources: this.client.listSources(opts),
      items: digest.items,
    };
  }

  tools(): ToolCatalogEntry[] {
    const state = this.read();
    if (!state.enabled) return [];
    const opts = this.options(state);
    if (!opts.enabledToolsets.length && !opts.customRssUrls?.length) return [];

    return toolSpecs.map((spec) => {
      const contract = {
        name: spec.name,
        description: spec.description,
        requiredRole: "member" as const,
        risk: "read" as const,
        sideEffects: false,
        idempotent: true,
        scope: "conversation" as const,
        timeoutMs: 25_000,
        category: "research" as const,
        archiveResult: true,
      };
      return {
        assigned: true as const,
        contract,
        inputSchema: spec.schema,
        bind: () => ({
          contract,
          inputSchema: spec.schema,
          parseInput: spec.parse,
          handler: async (input, context) => {
            const current = this.read();
            if (!current.enabled) throw new ToolPolicyError("资讯资料库 MCP 未启用");
            return callInfoFeedsMcp(
              this.client,
              this.options(current),
              spec.name,
              input,
              context.signal,
            );
          },
        }),
      };
    });
  }
}
