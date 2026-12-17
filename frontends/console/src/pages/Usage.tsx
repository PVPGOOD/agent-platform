import { useCallback, useState } from "react";
import {
  BarChart3,
  Bot,
  Coins,
  Cpu,
  FlaskConical,
  LayoutGrid,
  MessageSquare,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { ApiClient, UsageRange } from "@agent-platform/api-contracts";
import { ActionFeedback, PageHeader, Section } from "../components/Layout.js";
import { Button } from "../components/ui/Button.js";
import { RadioGroup } from "../components/ui/Fields.js";
import { Badge, EmptyState, LoadError, Skeleton } from "../components/ui/Feedback.js";
import { useAction } from "../hooks/useAction.js";
import { useResource } from "../hooks/useResource.js";
import { dateTime, number } from "../lib/format.js";
import {
  combineTestMetrics,
  formatCacheCell,
  formatMoney,
  formatSpeed,
  formatTokenValue,
  formatTtft,
  RANGE_LABELS,
  shareRatio,
  type CurrencyMode,
  type DeleteConfirmTarget,
  type UsageCategory,
} from "./usage/usage-helpers.js";
import { CacheAlertsSection } from "./usage/CacheAlertsSection.js";
import { UsageOverviewSection } from "./usage/UsageOverviewSection.js";
import {
  AgentsBreakdownSection,
  ConversationsBreakdownSection,
  ModelsBreakdownSection,
  RegressionBreakdownSection,
} from "./usage/UsageBreakdownTables.js";
import { LegacyCleanupDialog, UsageDeleteDialog } from "./usage/UsageDialogs.js";

export function Usage({ api }: { api: ApiClient }) {
  const [range, setRange] = useState<UsageRange>("all");
  const [currency, setCurrency] = useState<CurrencyMode>("CNY");
  const [category, setCategory] = useState<UsageCategory>("overview");
  const [convScope, setConvScope] = useState<"all" | "production" | "test">("all");
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<DeleteConfirmTarget | null>(null);
  const cleanupAction = useAction();

  const resource = useResource(
    useCallback(() => api.usageSummary(range), [api, range]),
    undefined,
    { scope: api, key: `usage:${range}` },
  );
  const legacyResource = useResource(
    useCallback(() => api.legacyScan(), [api]),
    undefined,
    { scope: api, key: "maintenance:legacy" },
  );

  const data = resource.data;
  const legacy = legacyResource.data;

  const refreshAll = () => {
    resource.refresh();
    legacyResource.refresh();
  };

  const refreshPricing = async () => {
    const result = await cleanupAction.execute(async () => {
      const meta = await api.refreshUsagePricing();
      return meta;
    }, "已同步最新模型参考价格表。");
    if (result.ok) {
      resource.refresh();
    }
  };

  const requestDelete = (target: DeleteConfirmTarget) => {
    cleanupAction.reset();
    setDeleteTarget(target);
  };

  const confirmDeleteUsage = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    const result = await cleanupAction.execute(
      () => api.deleteUsage(target.request),
      target.successLabel,
    );
    if (result.ok) {
      setDeleteTarget(null);
      refreshAll();
    }
  };

  const cleanupAllLegacy = async () => {
    const result = await cleanupAction.execute(
      () => api.cleanupLegacy({}),
      "已完成遗留数据迁移与清理。",
    );
    if (result.ok) {
      setLegacyOpen(false);
      refreshAll();
    }
  };

  const combinedTest = data ? combineTestMetrics(data.mockConversations, data.regression) : null;
  const overallTotal = data?.overall.totalTokens ?? null;
  const overallCache = data ? formatCacheCell(data.overall) : null;

  const navItems: {
    id: UsageCategory;
    label: string;
    icon: typeof LayoutGrid;
    meta: string;
  }[] = [
    {
      id: "overview",
      label: "总览与来源",
      icon: LayoutGrid,
      meta: data ? formatTokenValue(data.overall.totalTokens, data.overall.estimated) : "—",
    },
    {
      id: "models",
      label: "按供应商 / 模型",
      icon: Cpu,
      meta: data ? `${number(data.byModel.length)} 个` : "—",
    },
    {
      id: "agents",
      label: "按 Agent",
      icon: Bot,
      meta: data ? `${number(data.byAgent.length)} 个` : "—",
    },
    {
      id: "conversations",
      label: "按会话",
      icon: MessageSquare,
      meta: data ? `${number(data.byConversation.length)} 个` : "—",
    },
    {
      id: "regression",
      label: "回归测试",
      icon: FlaskConical,
      meta: data ? `${number(data.regression.reportCount)} 份` : "—",
    },
  ];

  return (
    <>
      <PageHeader
        title="Token 统计"
        description="汇总全部出站模型调用（对话、子 Agent、记忆整理、压缩、路由与播报）的真实 Token、估算费用、缓存节省、首字延迟与速率。"
        action={
          <div className="row wrap">
            <Button
              variant="ghost"
              disabled={cleanupAction.pending || !data || data.overall.callCount === 0}
              onClick={() =>
                requestDelete({
                  title:
                    range === "all"
                      ? "清空全部 Token 统计"
                      : `清空${RANGE_LABELS[range]}的 Token 统计`,
                  description:
                    range === "all"
                      ? "将清空全部出站 Token 统计台账与本地回归测试报告。不会影响对话归档、记忆内容与执行追踪记录。"
                      : `将清空${RANGE_LABELS[range]}内的出站 Token 统计台账与回归测试报告。不会影响对话归档、记忆内容与执行追踪记录。`,
                  confirmLabel: range === "all" ? "确认清空全部" : `确认清空${RANGE_LABELS[range]}`,
                  request: { scope: "all", range },
                  successLabel:
                    range === "all"
                      ? "已清空全部 Token 统计与回归报告。"
                      : `已清空${RANGE_LABELS[range]}的 Token 统计与回归报告。`,
                })
              }
            >
              <Trash2 size={16} strokeWidth={1.75} aria-hidden="true" />
              {range === "all" ? "清空全部" : `清空${RANGE_LABELS[range]}`}
            </Button>
            <Button
              variant="ghost"
              disabled={cleanupAction.pending}
              onClick={() => void refreshPricing()}
              title="从 models.dev 拉取最新模型公开定价表（离线时自动回退至 DeepSeek 官方基准价）"
            >
              <Coins size={16} strokeWidth={1.75} aria-hidden="true" />
              同步价格表
            </Button>
            <Button
              variant="ghost"
              disabled={cleanupAction.pending}
              onClick={() => {
                cleanupAction.reset();
                legacyResource.refresh();
                setLegacyOpen(true);
              }}
            >
              <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
              遗留扫描清理
              {legacy && legacy.items.length > 0 && (
                <Badge tone="warning">{legacy.items.length}</Badge>
              )}
            </Button>
            <Button onClick={refreshAll} disabled={resource.loading}>
              <RefreshCw size={16} strokeWidth={1.75} aria-hidden="true" />
              同步统计
            </Button>
          </div>
        }
      />

      {(cleanupAction.error || cleanupAction.success) && (
        <div className="usage-feedback">
          <ActionFeedback error={cleanupAction.error} success={cleanupAction.success} />
        </div>
      )}

      <div className="usage-toolbar">
        <div className="row wrap">
          <RadioGroup
            label="统计范围"
            name="usage-range"
            value={range}
            onChange={(next) => setRange(next as UsageRange)}
            options={[
              { value: "all", label: "全部" },
              { value: "24h", label: "近 24 小时" },
              { value: "7d", label: "近 7 天" },
              { value: "30d", label: "近 30 天" },
            ]}
          />
          <RadioGroup
            label="计价币种"
            name="usage-currency"
            value={currency}
            onChange={(next) => setCurrency(next as CurrencyMode)}
            options={[
              { value: "CNY", label: "人民币 (¥)" },
              { value: "USD", label: "美元 ($)" },
            ]}
          />
        </div>
        {data && (
          <span className="caption numeric">
            更新时间 {dateTime(data.generatedAt)} · 总调用 {number(data.overall.callCount)} 次
            {data.pricingCatalog
              ? ` · 价格源 ${data.pricingCatalog.source}（${number(data.pricingCatalog.modelCount)} 模型）`
              : ""}
          </span>
        )}
      </div>

      {resource.error && (
        <div className="usage-feedback">
          <LoadError message={resource.error} retry={resource.refresh} />
        </div>
      )}

      {data && <CacheAlertsSection alerts={data.alerts} />}

      {!data && resource.loading ? (
        <div className="surface surface-body">
          <Skeleton rows={6} />
        </div>
      ) : data && data.overall.callCount === 0 ? (
        <Section title="暂无用量记录">
          <EmptyState
            icon={BarChart3}
            title="该时间范围内没有模型调用"
            description="发起一次对话或运行回归测试后，模型返回的真实 token 与速度数据会统计在这里。"
          />
        </Section>
      ) : data && combinedTest ? (
        <div className="usage-layout">
          <nav className="surface usage-nav" aria-label="统计分类">
            <div className="model-group-nav" role="group" aria-label="选择统计维度">
              <p className="caption agent-nav-heading">统计分类</p>
              {navItems.map(({ id, label, icon: Icon, meta }) => (
                <Button
                  key={id}
                  variant="ghost"
                  shape="rounded"
                  aria-pressed={category === id}
                  onClick={() => setCategory(id)}
                >
                  <span className="usage-nav-item">
                    <span className="usage-nav-label">
                      <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
                      <span>{label}</span>
                    </span>
                    <span className="caption numeric">{meta}</span>
                  </span>
                </Button>
              ))}
            </div>
            <dl className="usage-nav-summary">
              <div>
                <dt>估算总费用</dt>
                <dd className="numeric">{formatMoney(data.overall.costUsd, currency)}</dd>
              </div>
              <div>
                <dt>缓存已节省</dt>
                <dd className="numeric">{formatMoney(data.overall.cacheSavedUsd, currency)}</dd>
              </div>
              <div>
                <dt>平均输出速率</dt>
                <dd className="numeric">{formatSpeed(data.overall.tokensPerSec)}</dd>
              </div>
              <div>
                <dt>平均首 Token</dt>
                <dd className="numeric">{formatTtft(data.overall.avgTtftMs)}</dd>
              </div>
              <div>
                <dt>综合缓存命中</dt>
                <dd className="numeric" title={overallCache?.title}>
                  {overallCache?.text}
                </dd>
              </div>
              <div>
                <dt>正式会话占比</dt>
                <dd className="numeric">{shareRatio(data.production.totalTokens, overallTotal)}</dd>
              </div>
            </dl>
          </nav>

          <div className="usage-content compact-stack">
            {category === "overview" && (
              <UsageOverviewSection
                data={data}
                combinedTest={combinedTest}
                currency={currency}
                onSelectCategory={setCategory}
              />
            )}
            {category === "models" && (
              <ModelsBreakdownSection
                data={data}
                range={range}
                currency={currency}
                busy={cleanupAction.pending}
                onRequestDelete={requestDelete}
              />
            )}
            {category === "agents" && (
              <AgentsBreakdownSection
                data={data}
                range={range}
                currency={currency}
                busy={cleanupAction.pending}
                onRequestDelete={requestDelete}
              />
            )}
            {category === "conversations" && (
              <ConversationsBreakdownSection
                data={data}
                range={range}
                currency={currency}
                busy={cleanupAction.pending}
                convScope={convScope}
                onConvScopeChange={setConvScope}
                onRequestDelete={requestDelete}
              />
            )}
            {category === "regression" && (
              <RegressionBreakdownSection
                data={data}
                range={range}
                currency={currency}
                busy={cleanupAction.pending}
                onRequestDelete={requestDelete}
              />
            )}
          </div>
        </div>
      ) : null}

      <UsageDeleteDialog
        target={deleteTarget}
        busy={cleanupAction.pending}
        error={cleanupAction.error}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDeleteUsage()}
      />

      <LegacyCleanupDialog
        open={legacyOpen}
        legacy={legacy}
        loading={legacyResource.loading}
        loadError={legacyResource.error}
        busy={cleanupAction.pending}
        actionError={cleanupAction.error}
        onRetry={legacyResource.refresh}
        onClose={() => setLegacyOpen(false)}
        onCleanupAll={() => void cleanupAllLegacy()}
      />
    </>
  );
}
