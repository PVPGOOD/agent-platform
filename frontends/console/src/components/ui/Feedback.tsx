import { CircleCheck, CircleAlert, Info, Circle, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "./Button.js";

export type Tone = "neutral" | "success" | "warning" | "danger" | "accent";
const icons: Record<Tone, LucideIcon> = {
  neutral: Circle,
  success: CircleCheck,
  warning: CircleAlert,
  danger: CircleAlert,
  accent: Info,
};
export function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: Tone }) {
  const Icon = icons[tone];
  return (
    <span className={`ui-badge tone-${tone}`}>
      <Icon size={12} strokeWidth={1.75} aria-hidden="true" />
      {children}
    </span>
  );
}
export function Alert({
  title,
  children,
  tone = "neutral",
  action,
}: {
  title: string;
  children?: ReactNode;
  tone?: Tone;
  action?: ReactNode;
}) {
  const Icon = icons[tone];
  return (
    <div className={`ui-alert tone-${tone}`} role={tone === "danger" ? "alert" : "status"}>
      <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      <div>
        <p>{title}</p>
        {children && <div className="ui-alert-detail">{children}</div>}
      </div>
      {action && <div className="ui-alert-action">{action}</div>}
    </div>
  );
}
export function EmptyState({
  icon: Icon = Info,
  title,
  description,
  action,
}: {
  icon?: LucideIcon;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="ui-empty">
      <Icon size={24} strokeWidth={1.75} aria-hidden="true" />
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="ui-skeleton" role="status" aria-label="正在加载">
      <span className="sr-only">正在加载数据</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="ui-skeleton-row" />
      ))}
    </div>
  );
}
export function LoadError({ message, retry }: { message: string; retry(): void }) {
  return (
    <Alert
      tone="danger"
      title="未能同步数据"
      action={
        <Button variant="ghost" onClick={retry}>
          重试加载
        </Button>
      }
    >
      {message}
    </Alert>
  );
}
