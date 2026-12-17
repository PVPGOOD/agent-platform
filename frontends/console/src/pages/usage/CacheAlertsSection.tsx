import { AlertTriangle } from "lucide-react";
import type { UsageCacheAlert } from "@agent-platform/api-contracts";
import { Section } from "../../components/Layout.js";
import { Badge } from "../../components/ui/Feedback.js";
import { number } from "../../lib/format.js";
import { agentDisplayName } from "../workbench/execution-tree.js";

export function CacheAlertsSection({ alerts }: { alerts: readonly UsageCacheAlert[] }) {
  if (!alerts.length) return null;
  return (
    <Section
      title={`缓存与 Token 消耗预警（${number(alerts.length)}）`}
      description="自动监测 KV Cache 击穿、低缓存命中率、后台组件思考输出膨胀与单次未缓存输入尖峰。"
    >
      <div className="toolset-list">
        {alerts.map((alert, idx) => (
          <div className="toolset-card" key={`${alert.code}:${alert.agentId ?? idx}:${idx}`}>
            <div className="toolset-card-bar">
              <div className="compact-stack" style={{ gap: "4px", minWidth: 0 }}>
                <div className="row wrap">
                  <AlertTriangle size={15} strokeWidth={1.75} aria-hidden="true" />
                  <strong>{alert.title}</strong>
                  <Badge tone={alert.severity === "critical" ? "danger" : "warning"}>
                    {alert.severity === "critical" ? "严重" : "预警"}
                  </Badge>
                  {alert.agentId && <Badge tone="neutral">{agentDisplayName(alert.agentId)}</Badge>}
                </div>
                <span className="caption word-wrap">{alert.detail}</span>
                <span className="caption word-wrap">建议：{alert.suggestion}</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}
