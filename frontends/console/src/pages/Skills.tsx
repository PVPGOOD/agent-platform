import { useCallback, useMemo, useState } from "react";
import type { ApiClient, SkillItemView } from "@agent-platform/api-contracts";
import { Code2, Compass, Layers, Lock, MessageSquare, RefreshCw, Wrench } from "lucide-react";
import { ExtensionUpdateBar } from "../components/ExtensionUpdateBar.js";
import { PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { Input } from "../components/ui/Fields.js";
import { useResource } from "../hooks/useResource.js";

const sourceLabels = {
  bundled: "内置",
  pack: "扩展包",
  local: "本地覆盖",
} as const;

const categoryMeta: Record<string, { label: string; icon: typeof Layers }> = {
  all: { label: "全部按需", icon: Layers },
  chat: { label: "对话", icon: MessageSquare },
  coding: { label: "编程与沙箱", icon: Code2 },
  research: { label: "深度调研", icon: Compass },
  shared: { label: "通用工程", icon: Wrench },
  other: { label: "其他", icon: Layers },
  system: { label: "系统保留", icon: Lock },
};

const CATEGORY_ORDER = ["chat", "coding", "research", "shared", "other", "system"] as const;

function skillCategory(skill: SkillItemView): string {
  return skill.kind === "system" ? "system" : skill.folder || "other";
}

export function Skills({ api }: { api: ApiClient }) {
  const catalog = useResource(
    useCallback(() => api.skillsCatalog(), [api]),
    undefined,
    { scope: api, key: "skills:catalog" },
  );
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [query, setQuery] = useState("");

  const counts = useMemo(() => {
    const items = catalog.data?.skills ?? [];
    const map = new Map<string, number>();
    let ondemandTotal = 0;
    for (const item of items) {
      const key = skillCategory(item);
      map.set(key, (map.get(key) ?? 0) + 1);
      if (item.kind === "ondemand") ondemandTotal += 1;
    }
    map.set("all", ondemandTotal);
    return map;
  }, [catalog.data]);

  const navItems = useMemo(() => {
    const list = [{ id: "all", count: counts.get("all") ?? 0 }];
    for (const key of CATEGORY_ORDER) {
      const count = counts.get(key) ?? 0;
      if (count > 0 || key === "system") list.push({ id: key, count });
    }
    return list;
  }, [counts]);

  const activeCategory = navItems.some((item) => item.id === selectedCategory)
    ? selectedCategory
    : "all";

  const visibleItems = useMemo(() => {
    const items = catalog.data?.skills ?? [];
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      const cat = skillCategory(item);
      if (activeCategory === "all") {
        if (item.kind === "system") return false;
      } else if (cat !== activeCategory) {
        return false;
      }
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.title.toLowerCase().includes(q) ||
        item.whenToUse.toLowerCase().includes(q) ||
        (item.folder ?? "").toLowerCase().includes(q)
      );
    });
  }, [catalog.data, activeCategory, query]);

  const activeMeta = categoryMeta[activeCategory] ?? { label: activeCategory, icon: Layers };

  return (
    <>
      <PageHeader
        title="Skills"
        description="独立检查、下载与应用按需技能扩展包；系统安全与 Agent 定义始终保留在主仓。"
        action={
          <Button variant="ghost" onClick={catalog.refresh}>
            <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
            刷新列表
          </Button>
        }
      />

      <div style={{ marginBottom: "var(--space-4)" }}>
        <ExtensionUpdateBar
          api={api}
          pack="skills"
          title="Skills 扩展包（skills-v*）"
          onApplied={catalog.refresh}
        />
      </div>

      <div className="tools-layout">
        <nav className="surface tools-nav" aria-label="Skills 分类导航">
          <div className="model-group-nav">
            {navItems.map(({ id, count }) => {
              const meta = categoryMeta[id] ?? { label: id, icon: Layers };
              const Icon = meta.icon;
              return (
                <button
                  key={id}
                  type="button"
                  className="ui-button ui-button--ghost ui-button--rounded"
                  aria-pressed={activeCategory === id}
                  onClick={() => setSelectedCategory(id)}
                >
                  <span className="tools-nav-item">
                    <span className="model-group-brand">
                      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                      {meta.label}
                    </span>
                    <span className="caption numeric">{count}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </nav>

        <div className="stack">
          <Input
            label="筛选技能"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索名称、触发描述或分类"
          />

          {catalog.error && <LoadError message={catalog.error} retry={catalog.refresh} />}
          {catalog.loading && !catalog.data && (
            <Section title="正在加载技能目录">
              <div className="surface-body">
                <Skeleton rows={5} />
              </div>
            </Section>
          )}

          {catalog.data && visibleItems.length === 0 && (
            <EmptyState
              title="没有匹配的技能"
              description={query.trim() ? "请清空筛选词或切换左侧分类。" : "当前分类下暂无技能。"}
            />
          )}

          {visibleItems.length > 0 && (
            <Section
              title={`${activeMeta.label}（${visibleItems.length}）`}
              {...(activeCategory === "system"
                ? {
                    description:
                      "系统安全边界、回复规范与 Agent 定义始终保留在主仓，仅支持只读查看。",
                  }
                : {})}
            >
              <div>
                {visibleItems.map((skill) => (
                  <div key={skill.name} className="skill-item">
                    <div className="skill-item-header">
                      <div className="skill-item-title">
                        <strong>{skill.name}</strong>
                        <Badge tone={skill.source === "bundled" ? "neutral" : "success"}>
                          {sourceLabels[skill.source]}
                        </Badge>
                        {skill.kind === "system" && <Badge tone="warning">系统保留</Badge>}
                        {skill.version && (
                          <span className="data-tag numeric">@{skill.version}</span>
                        )}
                      </div>
                      <span className="caption numeric">
                        {skill.agents.length > 0 ? skill.agents.join(", ") : "全部 Agent"}
                        {skill.references.length > 0
                          ? ` · ${skill.references.length} 份参考页`
                          : ""}
                      </span>
                    </div>
                    <span className="caption">{skill.whenToUse || skill.title}</span>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </div>
      </div>
    </>
  );
}
