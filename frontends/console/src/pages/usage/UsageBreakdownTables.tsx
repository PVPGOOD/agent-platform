import { Cpu, FlaskConical, MessageSquare, Trash2 } from "lucide-react";
import type { UsageRange, UsageSummaryView } from "@agent-platform/api-contracts";
import { Section } from "../../components/Layout.js";
import { Button } from "../../components/ui/Button.js";
import { RadioGroup } from "../../components/ui/Fields.js";
import { Badge, EmptyState } from "../../components/ui/Feedback.js";
import { dateTime, formatTokens, number } from "../../lib/format.js";
import { agentDisplayName } from "../workbench/execution-tree.js";
import {
  formatCacheCell,
  formatMoney,
  formatPricingHint,
  formatSpeed,
  formatTokenValue,
  formatTtft,
  RANGE_LABELS,
  shareRatio,
  type CurrencyMode,
  type DeleteConfirmTarget,
} from "./usage-helpers.js";

interface BreakdownCommonProps {
  data: UsageSummaryView;
  range: UsageRange;
  currency: CurrencyMode;
  busy: boolean;
  onRequestDelete: (target: DeleteConfirmTarget) => void;
}

export function ModelsBreakdownSection({
  data,
  range,
  currency,
  busy,
  onRequestDelete,
}: BreakdownCommonProps) {
  const overallTotal = data.overall.totalTokens ?? null;
  const maxModelTokens = Math.max(1, ...data.byModel.map((item) => item.totalTokens ?? 0));

  return (
    <Section
      title="按供应商与模型分布"
      description="精确区分每个供应商下的模型消耗量、估算费用与缓存节省、首字延迟与输出速率（tok/s）。"
    >
      {data.byModel.length > 0 ? (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>供应商 / 模型</th>
                <th className="num-col">调用</th>
                <th className="num-col">输入 / 输出</th>
                <th className="num-col">总计与占比</th>
                <th className="num-col">估算费用 / 省下</th>
                <th className="num-col">首字 / 速率</th>
                <th className="num-col">缓存命中</th>
                <th className="num-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {data.byModel.map((item) => {
                const cache = formatCacheCell(item);
                const barWidth =
                  item.totalTokens != null
                    ? Math.max(2, Math.round((item.totalTokens / maxModelTokens) * 100))
                    : 0;
                const pricingHint = item.simulated
                  ? "本地 Mock 调用不计费"
                  : formatPricingHint(item.pricing, currency);
                return (
                  <tr key={item.key}>
                    <td>
                      <div className="usage-cell-main">
                        <span className="usage-cell-title">{item.modelName}</span>
                        <Badge tone={item.simulated ? "neutral" : "accent"}>
                          {item.providerName}
                        </Badge>
                      </div>
                      <code className="usage-code">{item.remoteModelId}</code>
                      <div className="caption">{pricingHint}</div>
                    </td>
                    <td className="num-col numeric">{number(item.callCount)}</td>
                    <td className="num-col numeric">
                      <div>{formatTokenValue(item.inputTokens)}</div>
                      <div className="caption">出 {formatTokenValue(item.outputTokens)}</div>
                    </td>
                    <td className="num-col numeric">
                      <div className="usage-bar-cell">
                        <span>
                          {formatTokenValue(item.totalTokens, item.estimated)}{" "}
                          <span className="caption">
                            ({shareRatio(item.totalTokens, overallTotal)})
                          </span>
                        </span>
                        <span className="usage-bar-track" aria-hidden="true">
                          <span className="usage-bar-fill" style={{ width: `${barWidth}%` }} />
                        </span>
                      </div>
                    </td>
                    <td className="num-col numeric" title={pricingHint}>
                      <div>{formatMoney(item.costUsd, currency)}</div>
                      {(item.cacheSavedUsd ?? 0) > 0 && (
                        <div className="caption">
                          省 {formatMoney(item.cacheSavedUsd, currency)}
                        </div>
                      )}
                    </td>
                    <td className="num-col numeric">
                      <div>{formatSpeed(item.tokensPerSec)}</div>
                      <div className="caption">{formatTtft(item.avgTtftMs)}</div>
                    </td>
                    <td className="num-col numeric" title={cache.title}>
                      {cache.text}
                    </td>
                    <td className="num-col">
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          onRequestDelete({
                            title: `删除模型「${item.modelName}」的统计`,
                            description: `将删除 ${item.providerName} / ${item.remoteModelId} 在${RANGE_LABELS[range]}内的全部出站统计记录，不影响已保存的模型配置与对话记录。`,
                            confirmLabel: "确认删除",
                            request: {
                              scope: "model",
                              range,
                              providerId: item.providerId,
                              remoteModelId: item.remoteModelId,
                            },
                            successLabel: `已删除模型「${item.modelName}」的统计数据。`,
                          })
                        }
                      >
                        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        删除
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState
          icon={Cpu}
          title="暂无模型维度数据"
          description="产生模型调用后，这里会按供应商与模型展示统计与速率。"
        />
      )}
    </Section>
  );
}

export function AgentsBreakdownSection({
  data,
  range,
  currency,
  busy,
  onRequestDelete,
}: BreakdownCommonProps) {
  const overallTotal = data.overall.totalTokens ?? null;
  const maxAgentTokens = Math.max(1, ...data.byAgent.map((item) => item.totalTokens ?? 0));

  return (
    <Section
      title="按 Agent 分布"
      description="展示主 Agent、子 Agent 与记忆整理、群聊路由、系统广播、连接探测等全部出站调用的用量与估算费用，支持按项删除。"
    >
      <div className="usage-table-wrap">
        <table className="usage-table">
          <thead>
            <tr>
              <th>Agent</th>
              <th className="num-col">调用</th>
              <th className="num-col">输入 / 输出</th>
              <th className="num-col">总计与占比</th>
              <th className="num-col">估算费用</th>
              <th className="num-col">速率</th>
              <th className="num-col">缓存命中</th>
              <th className="num-col">操作</th>
            </tr>
          </thead>
          <tbody>
            {data.byAgent.map((item) => {
              const cache = formatCacheCell(item);
              const barWidth =
                item.totalTokens != null
                  ? Math.max(2, Math.round((item.totalTokens / maxAgentTokens) * 100))
                  : 0;
              const roleLabel = item.isLegacy
                ? "遗留"
                : item.agentId === "chat.main"
                  ? "主 Agent"
                  : item.isSubagent
                    ? "子 Agent"
                    : "系统";
              return (
                <tr key={item.agentId}>
                  <td>
                    <div className="usage-cell-main">
                      <span className="usage-cell-title">{agentDisplayName(item.agentId)}</span>
                      <Badge
                        tone={item.isLegacy ? "warning" : item.isSubagent ? "accent" : "neutral"}
                      >
                        {roleLabel}
                      </Badge>
                    </div>
                    <code className="usage-code">{item.agentId}</code>
                  </td>
                  <td className="num-col numeric">{number(item.callCount)}</td>
                  <td className="num-col numeric">
                    <div>{formatTokenValue(item.inputTokens)}</div>
                    <div className="caption">出 {formatTokenValue(item.outputTokens)}</div>
                  </td>
                  <td className="num-col numeric">
                    <div className="usage-bar-cell">
                      <span>
                        {formatTokenValue(item.totalTokens, item.estimated)}{" "}
                        <span className="caption">
                          ({shareRatio(item.totalTokens, overallTotal)})
                        </span>
                      </span>
                      <span className="usage-bar-track" aria-hidden="true">
                        <span className="usage-bar-fill" style={{ width: `${barWidth}%` }} />
                      </span>
                    </div>
                  </td>
                  <td className="num-col numeric">
                    <div>{formatMoney(item.costUsd, currency)}</div>
                    {(item.cacheSavedUsd ?? 0) > 0 && (
                      <div className="caption">省 {formatMoney(item.cacheSavedUsd, currency)}</div>
                    )}
                  </td>
                  <td className="num-col numeric">{formatSpeed(item.tokensPerSec)}</td>
                  <td className="num-col numeric" title={cache.title}>
                    {cache.text}
                  </td>
                  <td className="num-col">
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() => {
                        const label = agentDisplayName(item.agentId);
                        onRequestDelete({
                          title: `删除「${label}」的统计`,
                          description: `将删除 ${label}（${item.agentId}）在${RANGE_LABELS[range]}内的出站统计记录，不影响 Agent 配置、对话归档与记忆。`,
                          confirmLabel: "确认删除",
                          request: { scope: "agent", range, agentId: item.agentId },
                          successLabel: `已删除「${label}」的统计数据。`,
                        });
                      }}
                    >
                      <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                      删除
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Section>
  );
}

export function ConversationsBreakdownSection({
  data,
  range,
  currency,
  busy,
  convScope,
  onConvScopeChange,
  onRequestDelete,
}: BreakdownCommonProps & {
  convScope: "all" | "production" | "test";
  onConvScopeChange: (next: "all" | "production" | "test") => void;
}) {
  const filteredConversations = data.byConversation.filter((item) => {
    if (convScope === "production") return !item.isTest;
    if (convScope === "test") return item.isTest;
    return true;
  });

  return (
    <Section
      title="按会话明细"
      description={`共 ${number(filteredConversations.length)} 个有模型调用的会话。`}
      action={
        <RadioGroup
          label="会话筛选"
          name="usage-conv-scope"
          value={convScope}
          onChange={(v) => onConvScopeChange(v as "all" | "production" | "test")}
          options={[
            { value: "all", label: "全部" },
            { value: "production", label: "正式" },
            { value: "test", label: "调试" },
          ]}
        />
      }
    >
      {filteredConversations.length ? (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>会话</th>
                <th className="num-col">调用</th>
                <th className="num-col">总计</th>
                <th className="num-col">主 / 子</th>
                <th className="num-col">估算费用</th>
                <th className="num-col">缓存命中</th>
                <th className="num-col">最近活跃</th>
                <th className="num-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredConversations.map((conv) => {
                const cache = formatCacheCell(conv);
                return (
                  <tr key={conv.id}>
                    <td>
                      <div className="usage-cell-main">
                        <span className="usage-cell-title">{conv.name}</span>
                        <Badge tone={conv.isTest ? "neutral" : "success"}>
                          {conv.isTest ? "Mock" : "正式"}
                        </Badge>
                      </div>
                      <span className="caption">
                        {conv.platform} · {conv.connectorId}
                      </span>
                    </td>
                    <td className="num-col numeric">{number(conv.callCount)}</td>
                    <td className="num-col numeric">
                      {formatTokenValue(conv.totalTokens, conv.estimated)}
                    </td>
                    <td className="num-col numeric">
                      {formatTokenValue(conv.mainTokens)} /{" "}
                      {conv.subagentTokens !== null ? formatTokens(conv.subagentTokens) : "—"}
                    </td>
                    <td className="num-col numeric">{formatMoney(conv.costUsd, currency)}</td>
                    <td className="num-col numeric" title={cache.title}>
                      {cache.text}
                    </td>
                    <td className="num-col numeric">
                      {conv.latestAt ? dateTime(conv.latestAt) : "—"}
                    </td>
                    <td className="num-col">
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          onRequestDelete({
                            title: `删除会话「${conv.name}」的统计`,
                            description: `仅清除会话「${conv.name}」在${RANGE_LABELS[range]}内的 Token 统计记录，不会删除会话消息、记忆或执行追踪。`,
                            confirmLabel: "确认删除",
                            request: {
                              scope: "conversation",
                              range,
                              conversationId: conv.id,
                            },
                            successLabel: `已删除会话「${conv.name}」的统计数据。`,
                          })
                        }
                      >
                        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        删除
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState
          icon={MessageSquare}
          title="没有匹配的会话记录"
          description="切换筛选条件或扩大时间范围查看更多会话。"
        />
      )}
    </Section>
  );
}

export function RegressionBreakdownSection({
  data,
  range,
  currency,
  busy,
  onRequestDelete,
}: BreakdownCommonProps) {
  return (
    <Section
      title="回归测试报告明细"
      description={`最近 ${number(data.regression.reports.length)} 份（共 ${number(data.regression.reportCount)} 份，${number(data.regression.passedCount)}/${number(data.regression.scenarioCount)} 场景通过）。`}
      action={
        data.regression.reports.length > 0 ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() =>
              onRequestDelete({
                title: `清空${RANGE_LABELS[range]}的回归测试报告`,
                description: `将删除本地回归目录下${RANGE_LABELS[range]}内的全部 JSON 报告文件，操作不可撤销。`,
                confirmLabel: "确认清空报告",
                request: { scope: "regression", range },
                successLabel: `已清空${RANGE_LABELS[range]}的回归测试报告。`,
              })
            }
          >
            <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
            清空回归报告
          </Button>
        ) : undefined
      }
    >
      {data.regression.reports.length > 0 ? (
        <div className="usage-table-wrap">
          <table className="usage-table">
            <thead>
              <tr>
                <th>报告文件</th>
                <th>模型</th>
                <th className="num-col">场景通过</th>
                <th className="num-col">总计</th>
                <th className="num-col">估算费用</th>
                <th className="num-col">缓存命中</th>
                <th className="num-col">时间</th>
                <th className="num-col">操作</th>
              </tr>
            </thead>
            <tbody>
              {data.regression.reports.map((report) => {
                const cache = formatCacheCell(report);
                return (
                  <tr key={report.fileName}>
                    <td>
                      <code className="usage-code">{report.fileName}</code>
                    </td>
                    <td>
                      <span className="caption">{report.modelLabel ?? "未记录"}</span>
                    </td>
                    <td className="num-col numeric">
                      {number(report.passedCount)}/{number(report.scenarioCount)}
                    </td>
                    <td className="num-col numeric">
                      {formatTokenValue(report.totalTokens, report.estimated)}
                    </td>
                    <td className="num-col numeric">{formatMoney(report.costUsd, currency)}</td>
                    <td className="num-col numeric" title={cache.title}>
                      {cache.text}
                    </td>
                    <td className="num-col numeric">
                      {report.createdAt ? dateTime(report.createdAt) : "—"}
                    </td>
                    <td className="num-col">
                      <Button
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          onRequestDelete({
                            title: `删除回归报告「${report.fileName}」`,
                            description: `将从本地回归目录删除报告文件 ${report.fileName}，操作不可撤销。`,
                            confirmLabel: "确认删除",
                            request: { scope: "regression", fileName: report.fileName },
                            successLabel: `已删除回归报告「${report.fileName}」。`,
                          })
                        }
                      >
                        <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        删除
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <EmptyState
          icon={FlaskConical}
          title="该时间范围内没有回归测试报告"
          description="运行回归测试套件后，生成的用量报告会自动聚合在这里。"
        />
      )}
    </Section>
  );
}
