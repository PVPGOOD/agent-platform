import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  LegacyCategory,
  LegacyCleanupRequest,
  LegacyCleanupResult,
  LegacyItem,
  LegacyScanResult,
} from "@agent-platform/api-contracts";
import {
  agentCatalog,
  chatAgentRegistration,
  configurableAgents,
  isBuiltInDefaultPersona,
  isDefaultResponseSegment,
} from "@agent-platform/domains";
import type { PlatformStore } from "@agent-platform/store";
import type { ConfigurationService } from "./configuration.js";
import type { AgentMcp } from "./agent-mcp.js";

interface StoredConfigShape {
  providers?: { view: { id: string; name: string; enabled: boolean } }[];
  models?: { id: string; connectionId: string; name: string }[];
  binding?: {
    models?: string[];
    persona?: unknown;
    responseSegment?: unknown;
    budget?: unknown;
  };
  specialistBindings?: Record<string, { models?: string[]; budget?: unknown }>;
  personaCustom?: boolean;
  responseSegmentCustom?: boolean;
  budgetCustom?: boolean;
  specialistBudgetCustom?: Record<string, boolean>;
}

interface RawSearchLegacy {
  revision: number;
  enabled: boolean;
  keys?: Record<string, string | undefined>;
  health?: Record<string, { status?: string; checkedAt?: string | null } | undefined>;
  credentials?: unknown;
}

interface RawRegressionFile {
  results?: Array<{
    metrics?: {
      modelCalls?: Array<{ agentId?: unknown }>;
    };
  }>;
}

const validAgentIds = [
  ...agentCatalog.map((entry) => entry.agent.id),
  "system.router",
  "system.broadcast",
  "system.health",
];
const validAgentIdSet = new Set<string>(validAgentIds);
const validMcpAgentIdSet = new Set<string>(
  configurableAgents.filter(({ kind }) => kind !== "internal").map(({ agent }) => agent.id),
);
const validSpecialistIdSet = new Set<string>(
  configurableAgents.filter(({ kind }) => kind !== "main").map(({ agent }) => agent.id),
);

export class LegacyMaintenanceService {
  constructor(
    private readonly store: PlatformStore,
    private readonly configuration: ConfigurationService,
    private readonly agentMcp: AgentMcp,
    private readonly regressionDir?: string,
  ) {}

  private scanRegressionLegacyAgents(): Map<string, { calls: number; files: Set<string> }> {
    const found = new Map<string, { calls: number; files: Set<string> }>();
    if (!this.regressionDir || !existsSync(this.regressionDir)) return found;
    for (const fileName of readdirSync(this.regressionDir).filter((f) => f.endsWith(".json"))) {
      const fullPath = join(this.regressionDir, fileName);
      let parsed: RawRegressionFile;
      try {
        parsed = JSON.parse(readFileSync(fullPath, "utf8")) as RawRegressionFile;
      } catch {
        continue;
      }
      if (!Array.isArray(parsed.results)) continue;
      for (const scenario of parsed.results) {
        const calls = scenario?.metrics?.modelCalls;
        if (!Array.isArray(calls)) continue;
        for (const call of calls) {
          const agentId =
            typeof call?.agentId === "string" && call.agentId.trim()
              ? call.agentId.trim()
              : "unknown";
          if (validAgentIdSet.has(agentId)) continue;
          let entry = found.get(agentId);
          if (!entry) {
            entry = { calls: 0, files: new Set() };
            found.set(agentId, entry);
          }
          entry.calls += 1;
          entry.files.add(fileName);
        }
      }
    }
    return found;
  }

  scan(): LegacyScanResult {
    const items: LegacyItem[] = [];

    // 1. Legacy agent execution nodes in SQLite
    for (const row of this.store.executions.legacyAgentCounts(validAgentIds)) {
      items.push({
        id: `agent_executions:${row.agentId}`,
        category: "agent_executions",
        label: `遗留 Agent 执行记录：${row.agentId}`,
        detail: `execution_nodes 中仍有 ${row.nodeCount} 条已移除 Agent 的调用记录`,
        count: row.nodeCount,
        action: "delete",
        agentId: row.agentId,
      });
    }

    // 2. Legacy agent calls in regression JSON reports
    for (const [agentId, info] of this.scanRegressionLegacyAgents()) {
      items.push({
        id: `regression_agents:${agentId}`,
        category: "regression_agents",
        label: `遗留回归报告记录：${agentId}`,
        detail: `${info.files.size} 份回归报告中含 ${info.calls} 条已移除 Agent 的记录`,
        count: info.calls,
        action: "delete",
        agentId,
      });
    }

    // 3. Legacy or unmarked agent-mcp:* keys
    const legacyMcpKeys: string[] = [];
    for (const key of this.store.settings.keys("agent-mcp:")) {
      const agentId = key.slice("agent-mcp:".length);
      const stored = this.store.settings.get<{ custom?: boolean; toolIds?: string[] }>(key);
      if (
        !validMcpAgentIdSet.has(agentId) ||
        (stored && !stored.custom && stored.toolIds?.length)
      ) {
        legacyMcpKeys.push(key);
      }
    }
    if (legacyMcpKeys.length) {
      items.push({
        id: "agent_mcp:stale",
        category: "agent_mcp",
        label: "旧版 Agent MCP 工具分配键",
        detail: legacyMcpKeys.join("、"),
        count: legacyMcpKeys.length,
        action: "delete",
      });
    }

    // 4. Configuration: legacy specialistBindings, stale default snapshots, orphaned provider/model refs
    const rawConfig = this.store.settings.get<StoredConfigShape>("configuration");
    if (rawConfig) {
      const removedSpecialists = Object.keys(rawConfig.specialistBindings ?? {}).filter(
        (id) => !validSpecialistIdSet.has(id),
      );
      if (removedSpecialists.length) {
        items.push({
          id: "specialist_bindings:removed",
          category: "specialist_bindings",
          label: "已移除的子 Agent 模型绑定",
          detail: removedSpecialists.join("、"),
          count: removedSpecialists.length,
          action: "delete",
        });
      }

      const staleDefaults: string[] = [];
      if (
        rawConfig.binding?.persona &&
        (!rawConfig.personaCustom || isBuiltInDefaultPersona(rawConfig.binding.persona as never))
      ) {
        staleDefaults.push("主 Agent 默认人设快照");
      }
      if (
        rawConfig.binding?.responseSegment &&
        (!rawConfig.responseSegmentCustom ||
          isDefaultResponseSegment(rawConfig.binding.responseSegment as never))
      ) {
        staleDefaults.push("主 Agent 默认分段快照");
      }
      if (rawConfig.binding?.budget && !rawConfig.budgetCustom) {
        staleDefaults.push("主 Agent 默认预算快照");
      }
      for (const [specId, specBinding] of Object.entries(rawConfig.specialistBindings ?? {})) {
        if (specBinding.budget && !rawConfig.specialistBudgetCustom?.[specId]) {
          staleDefaults.push(`${specId} 默认预算快照`);
        }
      }
      if (staleDefaults.length) {
        items.push({
          id: "default_snapshots:config",
          category: "default_snapshots",
          label: "未分离的默认配置快照",
          detail: staleDefaults.join("、"),
          count: staleDefaults.length,
          action: "migrate",
        });
      }

      const providerIds = new Set((rawConfig.providers ?? []).map((p) => p.view.id));
      const orphanModels = (rawConfig.models ?? []).filter((m) => !providerIds.has(m.connectionId));
      const validModelIds = new Set(
        (rawConfig.models ?? []).filter((m) => providerIds.has(m.connectionId)).map((m) => m.id),
      );
      const orphanBindings: string[] = [];
      if (rawConfig.binding?.models?.some((id) => !validModelIds.has(id))) {
        orphanBindings.push("chat.main");
      }
      for (const [specId, binding] of Object.entries(rawConfig.specialistBindings ?? {})) {
        if (binding.models?.some((id) => !validModelIds.has(id))) {
          orphanBindings.push(specId);
        }
      }
      const refIssues = orphanModels.length + orphanBindings.length;
      if (refIssues > 0) {
        items.push({
          id: "provider_refs:orphans",
          category: "provider_refs",
          label: "失效的供应商或模型引用",
          detail: [
            orphanModels.length ? `${orphanModels.length} 个孤立模型` : null,
            orphanBindings.length ? `绑定含失效模型：${orphanBindings.join("、")}` : null,
          ]
            .filter(Boolean)
            .join("；"),
          count: refIssues,
          action: "migrate",
        });
      }
    }

    // 5. Legacy search keys schema (pre-credentials array)
    const rawSearch = this.store.settings.get<RawSearchLegacy>("builtin-search:configuration");
    if (rawSearch && !("credentials" in rawSearch) && rawSearch.keys) {
      const keyCount = Object.values(rawSearch.keys).filter(Boolean).length;
      items.push({
        id: "search_keys:legacy",
        category: "search_keys",
        label: "旧版联网搜索密钥结构",
        detail: `将 ${keyCount} 条旧版加密密钥无损迁移至多密钥结构`,
        count: Math.max(1, keyCount),
        action: "migrate",
      });
    }

    // 6. Orphaned prompt.contractVersion:* keys (for deleted conversations)
    const activeConvs = new Set(this.store.archive.conversations().map((c) => c.id));
    const orphanContracts = this.store.settings
      .keys("prompt.contractVersion:")
      .filter((key) => !activeConvs.has(key.slice("prompt.contractVersion:".length)));
    if (orphanContracts.length) {
      items.push({
        id: "contract_versions:orphans",
        category: "contract_versions",
        label: "已删除会话的契约版本缓存",
        detail: `${orphanContracts.length} 条孤立 prompt.contractVersion 记录`,
        count: orphanContracts.length,
        action: "delete",
      });
    }

    return {
      scannedAt: new Date().toISOString(),
      totalCount: items.reduce((sum, item) => sum + item.count, 0),
      items,
    };
  }

  cleanup(input: LegacyCleanupRequest = {}): LegacyCleanupResult {
    const categoryFilter = input.categories?.length
      ? new Set<LegacyCategory>(input.categories)
      : null;
    const agentFilter = input.agentIds?.length ? new Set<string>(input.agentIds) : null;
    const shouldRun = (cat: LegacyCategory) => {
      if (agentFilter && !categoryFilter) {
        return cat === "agent_executions" || cat === "regression_agents";
      }
      return !categoryFilter || categoryFilter.has(cat);
    };

    let cleanedCount = 0;
    const actions: string[] = [];

    // 1. Delete legacy agent execution & usage records from SQLite
    if (shouldRun("agent_executions")) {
      const executionTargets = this.store.executions
        .legacyAgentCounts(validAgentIds)
        .map((row) => row.agentId);
      const usageTargets = this.store.usage
        .legacyAgentCounts(validAgentIds)
        .map((row) => row.agentId);
      const targets = [...new Set([...executionTargets, ...usageTargets])].filter(
        (id) => !agentFilter || agentFilter.has(id),
      );
      if (targets.length) {
        const deletedNodes = this.store.executions.deleteByAgentIds(targets);
        const deletedUsage = this.store.usage.deleteByAgents(targets);
        const deleted = deletedNodes + deletedUsage;
        if (deleted > 0) {
          cleanedCount += deleted;
          actions.push(`已删除遗留 Agent 记录（${targets.join("、")}）：${deleted} 条`);
        }
      }
    }

    // 2. Scrub legacy agent calls from regression reports
    if (shouldRun("regression_agents") && this.regressionDir && existsSync(this.regressionDir)) {
      let scrubbedCalls = 0;
      let removedFiles = 0;
      for (const fileName of readdirSync(this.regressionDir).filter((f) => f.endsWith(".json"))) {
        const fullPath = join(this.regressionDir, fileName);
        let parsed: RawRegressionFile;
        try {
          parsed = JSON.parse(readFileSync(fullPath, "utf8")) as RawRegressionFile;
        } catch {
          continue;
        }
        if (!Array.isArray(parsed.results)) continue;
        let fileChanged = false;
        let remainingCalls = 0;
        for (const scenario of parsed.results) {
          const calls = scenario?.metrics?.modelCalls;
          if (!Array.isArray(calls)) continue;
          const kept = calls.filter((call) => {
            const agentId =
              typeof call?.agentId === "string" && call.agentId.trim()
                ? call.agentId.trim()
                : "unknown";
            const isLegacy = !validAgentIdSet.has(agentId);
            const matchTarget = !agentFilter || agentFilter.has(agentId);
            if (isLegacy && matchTarget) {
              scrubbedCalls += 1;
              fileChanged = true;
              return false;
            }
            return true;
          });
          scenario.metrics!.modelCalls = kept;
          remainingCalls += kept.length;
        }
        if (fileChanged) {
          if (remainingCalls === 0) {
            unlinkSync(fullPath);
            removedFiles += 1;
          } else {
            writeFileSync(fullPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          }
        }
      }
      if (scrubbedCalls > 0) {
        cleanedCount += scrubbedCalls;
        actions.push(
          `已清理回归报告中的遗留 Agent 记录：${scrubbedCalls} 条${removedFiles ? `（移除 ${removedFiles} 份空报告）` : ""}`,
        );
      }
    }

    // 3. Clean stale / legacy agent-mcp:* keys
    if (shouldRun("agent_mcp")) {
      let mcpCleaned = 0;
      for (const key of this.store.settings.keys("agent-mcp:")) {
        const agentId = key.slice("agent-mcp:".length);
        const stored = this.store.settings.get<{
          revision?: number;
          custom?: boolean;
          toolIds?: string[];
        }>(key);
        if (!validMcpAgentIdSet.has(agentId)) {
          this.store.settings.delete(key);
          mcpCleaned += 1;
        } else if (stored && !stored.custom && stored.toolIds?.length) {
          this.store.settings.set(key, { revision: stored.revision ?? 1, toolIds: [] });
          mcpCleaned += 1;
        }
      }
      if (mcpCleaned > 0) {
        cleanedCount += mcpCleaned;
        actions.push(`已清理旧版 Agent MCP 键：${mcpCleaned} 项`);
      }
    }

    // 4. Clean removed specialistBindings, default snapshots & orphaned provider/model refs
    const rawConfig = this.store.settings.get<StoredConfigShape>("configuration");
    if (rawConfig) {
      let configChanged = false;
      if (shouldRun("specialist_bindings") && rawConfig.specialistBindings) {
        let removed = 0;
        for (const specId of Object.keys(rawConfig.specialistBindings)) {
          if (!validSpecialistIdSet.has(specId)) {
            delete rawConfig.specialistBindings[specId];
            if (rawConfig.specialistBudgetCustom) delete rawConfig.specialistBudgetCustom[specId];
            removed += 1;
            configChanged = true;
          }
        }
        if (!Object.keys(rawConfig.specialistBindings).length) delete rawConfig.specialistBindings;
        if (removed > 0) {
          cleanedCount += removed;
          actions.push(`已清理已移除子 Agent 的绑定：${removed} 项`);
        }
      }

      if (shouldRun("default_snapshots")) {
        let migrated = 0;
        if (
          rawConfig.binding?.persona &&
          (!rawConfig.personaCustom || isBuiltInDefaultPersona(rawConfig.binding.persona as never))
        ) {
          delete rawConfig.binding.persona;
          delete rawConfig.personaCustom;
          migrated += 1;
          configChanged = true;
        }
        if (
          rawConfig.binding?.responseSegment &&
          (!rawConfig.responseSegmentCustom ||
            isDefaultResponseSegment(rawConfig.binding.responseSegment as never))
        ) {
          delete rawConfig.binding.responseSegment;
          delete rawConfig.responseSegmentCustom;
          migrated += 1;
          configChanged = true;
        }
        if (rawConfig.binding?.budget && !rawConfig.budgetCustom) {
          delete rawConfig.binding.budget;
          delete rawConfig.budgetCustom;
          migrated += 1;
          configChanged = true;
        }
        for (const [specId, specBinding] of Object.entries(rawConfig.specialistBindings ?? {})) {
          if (specBinding.budget && !rawConfig.specialistBudgetCustom?.[specId]) {
            delete specBinding.budget;
            migrated += 1;
            configChanged = true;
          }
        }
        if (migrated > 0) {
          cleanedCount += migrated;
          actions.push(`已分离默认配置快照：${migrated} 项`);
        }
      }

      if (shouldRun("provider_refs")) {
        const providerIds = new Set((rawConfig.providers ?? []).map((p) => p.view.id));
        const beforeModels = rawConfig.models?.length ?? 0;
        if (rawConfig.models) {
          rawConfig.models = rawConfig.models.filter((m) => providerIds.has(m.connectionId));
        }
        const removedModels = beforeModels - (rawConfig.models?.length ?? 0);
        const validModelIds = new Set((rawConfig.models ?? []).map((m) => m.id));
        const fallbackModelId =
          rawConfig.models?.find((m) =>
            rawConfig.providers?.some((p) => p.view.id === m.connectionId && p.view.enabled),
          )?.id ?? rawConfig.models?.[0]?.id;
        let fixedBindings = 0;
        if (rawConfig.binding?.models?.some((id) => !validModelIds.has(id))) {
          const filtered = rawConfig.binding.models.filter((id) => validModelIds.has(id));
          rawConfig.binding.models = filtered.length
            ? filtered
            : fallbackModelId
              ? [fallbackModelId]
              : [];
          fixedBindings += 1;
          configChanged = true;
        }
        for (const [specId, binding] of Object.entries(rawConfig.specialistBindings ?? {})) {
          if (binding.models?.some((id) => !validModelIds.has(id))) {
            const filtered = binding.models.filter((id) => validModelIds.has(id));
            if (filtered.length) binding.models = filtered;
            else delete rawConfig.specialistBindings![specId];
            fixedBindings += 1;
            configChanged = true;
          }
        }
        if (removedModels > 0 || fixedBindings > 0) {
          configChanged = true;
          cleanedCount += removedModels + fixedBindings;
          actions.push(
            `已修复失效供应商/模型引用：移除 ${removedModels} 个孤立模型、修正 ${fixedBindings} 处绑定`,
          );
        }
      }

      if (configChanged) {
        this.store.settings.set("configuration", rawConfig);
      }
    }

    // 5. Migrate legacy search keys structure in place (preserving encrypted keys)
    if (shouldRun("search_keys")) {
      const rawSearch = this.store.settings.get<RawSearchLegacy>("builtin-search:configuration");
      if (rawSearch && !("credentials" in rawSearch) && rawSearch.keys) {
        const migrate = (provider: "exa" | "tavily") => {
          const encrypted = rawSearch.keys?.[provider];
          return encrypted
            ? [
                {
                  id: `${provider}-${crypto.randomUUID().slice(0, 8)}`,
                  encrypted,
                  status: rawSearch.health?.[provider]?.status ?? "unchecked",
                  checkedAt: rawSearch.health?.[provider]?.checkedAt ?? null,
                },
              ]
            : [];
        };
        const exa = migrate("exa");
        const tavily = migrate("tavily");
        this.store.settings.set("builtin-search:configuration", {
          revision: rawSearch.revision + 1,
          enabled: rawSearch.enabled,
          credentials: { exa, tavily },
        });
        const migratedCount = Math.max(1, exa.length + tavily.length);
        cleanedCount += migratedCount;
        actions.push(`已迁移联网搜索密钥结构（保留 ${exa.length + tavily.length} 条加密密钥）`);
      }
    }

    // 6. Clean orphaned prompt.contractVersion:* keys
    if (shouldRun("contract_versions")) {
      const activeConvs = new Set(this.store.archive.conversations().map((c) => c.id));
      let orphanCount = 0;
      for (const key of this.store.settings.keys("prompt.contractVersion:")) {
        if (!activeConvs.has(key.slice("prompt.contractVersion:".length))) {
          this.store.settings.delete(key);
          orphanCount += 1;
        }
      }
      if (orphanCount > 0) {
        cleanedCount += orphanCount;
        actions.push(`已清理孤立契约版本缓存：${orphanCount} 条`);
      }
    }

    // Touch references to keep services aware if needed
    void this.configuration;
    void this.agentMcp;
    void chatAgentRegistration;

    if (cleanedCount > 0) {
      this.store.settings.audit("maintenance.legacy_cleaned", {
        cleanedCount,
        actions,
      });
    }

    return {
      cleanedCount,
      actions,
      remaining: this.scan(),
    };
  }
}
