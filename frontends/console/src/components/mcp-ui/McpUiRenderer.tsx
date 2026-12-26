import { ExternalLink } from "lucide-react";
import type { McpUiAction, McpUiNode, McpUiScalar } from "@agent-platform/api-contracts";
import { Section } from "../Layout.js";
import { Button } from "../ui/Button.js";
import { Badge, EmptyState } from "../ui/Feedback.js";
import { Input } from "../ui/Fields.js";
import { Select } from "../ui/Select.js";

export interface McpUiRenderHandlers {
  onStateChange(key: string, value: McpUiScalar): void;
  onAction(action: McpUiAction): void;
  busy?: boolean;
}

function renderNode(node: McpUiNode, key: string, h: McpUiRenderHandlers): React.ReactNode {
  switch (node.type) {
    case "section":
      return (
        <Section
          key={key}
          title={node.title}
          {...(node.description ? { description: node.description } : {})}
          {...(node.actions?.length
            ? {
                action: (
                  <div className="row wrap">
                    {node.actions.map((child, idx) => renderNode(child, `${key}:a:${idx}`, h))}
                  </div>
                ),
              }
            : {})}
        >
          <div className="surface-body mcp-ui-stack mcp-ui-stack--md">
            {node.children.map((child, idx) => renderNode(child, `${key}:c:${idx}`, h))}
          </div>
        </Section>
      );
    case "stack":
      return (
        <div key={key} className={`mcp-ui-stack mcp-ui-stack--${node.gap ?? "md"}`}>
          {node.children.map((child, idx) => renderNode(child, `${key}:${idx}`, h))}
        </div>
      );
    case "row":
      return (
        <div
          key={key}
          className={`mcp-ui-row${node.wrap === false ? "" : " is-wrap"} mcp-ui-row--${node.justify ?? "start"}`}
        >
          {node.children.map((child, idx) => renderNode(child, `${key}:${idx}`, h))}
        </div>
      );
    case "grid":
      return (
        <div key={key} className={`mcp-ui-grid mcp-ui-grid--${node.columns ?? "auto"}`}>
          {node.children.map((child, idx) => renderNode(child, `${key}:${idx}`, h))}
        </div>
      );
    case "card":
      return (
        <article key={key} className="mcp-ui-card">
          {node.children.map((child, idx) => renderNode(child, `${key}:${idx}`, h))}
        </article>
      );
    case "tabs":
      return (
        <div key={key} className="memory-tabs" role="tablist" aria-label={node.label}>
          {node.options.map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              className="memory-tab"
              aria-selected={node.value === opt.value}
              disabled={h.busy}
              onClick={() => h.onStateChange(node.stateKey, opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      );
    case "select":
      return (
        <Select
          key={key}
          label={node.label}
          value={node.value}
          options={node.options}
          disabled={Boolean(h.busy)}
          onValueChange={(value) => h.onStateChange(node.stateKey, value)}
        />
      );
    case "input":
      return (
        <Input
          key={key}
          label={node.label}
          value={node.value}
          placeholder={node.placeholder}
          disabled={h.busy}
          onChange={(event) => h.onStateChange(node.stateKey, event.target.value)}
        />
      );
    case "button":
      return (
        <Button
          key={key}
          {...(node.variant === "primary" || node.variant === "ghost"
            ? { variant: node.variant }
            : {})}
          disabled={Boolean(h.busy)}
          onClick={() => h.onAction(node.action)}
        >
          {node.label}
        </Button>
      );
    case "heading":
      return node.level === 4 ? (
        <h4 key={key} className="mcp-ui-heading word-wrap">
          {node.text}
        </h4>
      ) : (
        <h3 key={key} className="mcp-ui-heading word-wrap">
          {node.text}
        </h3>
      );
    case "text":
      return (
        <p
          key={key}
          className={`mcp-ui-text mcp-ui-text--${node.tone ?? "default"} word-wrap`}
          style={
            node.clamp
              ? {
                  display: "-webkit-box",
                  WebkitBoxOrient: "vertical",
                  WebkitLineClamp: node.clamp,
                  overflow: "hidden",
                }
              : undefined
          }
        >
          {node.text}
        </p>
      );
    case "badge":
      return (
        <Badge key={key} tone={node.tone ?? "neutral"}>
          {node.text}
        </Badge>
      );
    case "stat":
      return (
        <div key={key} className="mcp-ui-stat">
          <span className="caption">{node.label}</span>
          <strong className={`numeric mcp-ui-stat-value mcp-ui-stat--${node.tone ?? "neutral"}`}>
            {node.value}
          </strong>
        </div>
      );
    case "link":
      return (
        <a key={key} href={node.href} target="_blank" rel="noreferrer" className="text-button">
          {node.label}
          <ExternalLink size={13} strokeWidth={1.75} aria-hidden="true" />
        </a>
      );
    case "pills":
      return (
        <div key={key} className="mcp-ui-pills-group">
          {node.title && <p className="caption mcp-ui-pills-title">{node.title}</p>}
          <div className="info-source-pills">
            {node.items.map((item) => {
              const inner = (
                <>
                  <span>{item.label}</span>
                  {item.badge && <Badge tone={item.tone ?? "neutral"}>{item.badge}</Badge>}
                </>
              );
              return item.href ? (
                <a
                  key={item.id}
                  href={item.href}
                  target="_blank"
                  rel="noreferrer"
                  className="info-source-chip"
                  data-disabled={item.disabled ? "true" : "false"}
                  title={item.title ?? item.href}
                >
                  {inner}
                </a>
              ) : (
                <span
                  key={item.id}
                  className="info-source-chip"
                  data-disabled={item.disabled ? "true" : "false"}
                  title={item.title}
                >
                  {inner}
                </span>
              );
            })}
          </div>
        </div>
      );
    case "divider":
      return <hr key={key} className="mcp-ui-divider" />;
    case "empty":
      return <EmptyState key={key} title={node.title} description={node.description ?? ""} />;
  }
}

export function McpUiRenderer({
  nodes,
  handlers,
}: {
  nodes: readonly McpUiNode[];
  handlers: McpUiRenderHandlers;
}) {
  return (
    <div className="mcp-ui-stack mcp-ui-stack--md">
      {nodes.map((node, idx) => renderNode(node, `root:${idx}`, handlers))}
    </div>
  );
}
