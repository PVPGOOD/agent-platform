import { useState } from "react";
import { ChevronDown, ChevronRight, Plus, RotateCcw, Trash2 } from "lucide-react";
import type {
  AgentPersona,
  PersonaExample,
  ResponseSegmentConfig,
} from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Checkbox, Input, Textarea } from "../../components/ui/Fields.js";

const EMPTY_PERSONA: AgentPersona = {
  enabled: true,
  name: "ATRI",
  pronoun: "我 / ATRI",
  style: "",
  examples: [],
};

const DEFAULT_SEGMENT: ResponseSegmentConfig = {
  enabled: false,
  startDelimiter: "<msg>",
  endDelimiter: "</msg>",
  splitDeliveries: false,
};

export function PersonaSection({
  persona,
  responseSegment,
  onChangePersona,
  onChangeSegment,
  onResetPersona,
  resetting = false,
}: {
  persona: AgentPersona | undefined;
  responseSegment: ResponseSegmentConfig | undefined;
  onChangePersona(next: AgentPersona): void;
  onChangeSegment(next: ResponseSegmentConfig): void;
  onResetPersona(): void;
  resetting?: boolean;
}) {
  const current = persona ?? EMPTY_PERSONA;
  const segment = responseSegment ?? DEFAULT_SEGMENT;
  const [expandedIndex, setExpandedIndex] = useState<number | null>(0);

  const updateExample = (index: number, patch: Partial<PersonaExample>) => {
    onChangePersona({
      ...current,
      examples: current.examples.map((item, slot) =>
        slot === index ? { ...item, ...patch } : item,
      ),
    });
  };

  const addExample = () => {
    if (current.examples.length >= 6) return;
    const nextIndex = current.examples.length;
    onChangePersona({
      ...current,
      examples: [
        ...current.examples,
        { scene: "新场景", user: "用户示例消息", assistant: "角色回复示例" },
      ],
    });
    setExpandedIndex(nextIndex);
  };

  const removeExample = (index: number) => {
    onChangePersona({
      ...current,
      examples: current.examples.filter((_, slot) => slot !== index),
    });
    setExpandedIndex((prev) => {
      if (prev === null) return null;
      if (prev === index) return null;
      return prev > index ? prev - 1 : prev;
    });
  };

  return (
    <>
      <div className="settings-group">
        <div className="persona-section-head">
          <div className="persona-head-left">
            <h3>人设与表达风格</h3>
            <Checkbox
              label="启用"
              checked={current.enabled}
              onChange={(event) => onChangePersona({ ...current, enabled: event.target.checked })}
            />
          </div>
          <Button
            variant="ghost"
            disabled={resetting}
            loading={resetting}
            onClick={() => {
              onResetPersona();
              setExpandedIndex(0);
            }}
          >
            <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
            恢复默认 ATRI
          </Button>
        </div>

        {current.enabled && (
          <div className="compact-stack">
            <div className="persona-two-col">
              <Input
                label="角色名称"
                value={current.name}
                maxLength={40}
                required
                onChange={(event) => onChangePersona({ ...current, name: event.target.value })}
              />
              <Input
                label="自称 / 人称"
                value={current.pronoun}
                maxLength={40}
                required
                onChange={(event) => onChangePersona({ ...current, pronoun: event.target.value })}
              />
            </div>

            <Textarea
              label="风格与去 AI 味契约"
              rows={4}
              value={current.style}
              maxLength={4000}
              required
              onChange={(event) => onChangePersona({ ...current, style: event.target.value })}
            />

            <div className="persona-examples">
              <div className="persona-section-head">
                <span className="caption">语感学习片段（{current.examples.length} / 6）</span>
                <Button
                  variant="ghost"
                  disabled={current.examples.length >= 6}
                  onClick={addExample}
                >
                  <Plus size={14} strokeWidth={1.75} aria-hidden="true" />
                  添加片段
                </Button>
              </div>

              <div className="persona-example-list">
                {current.examples.map((example, index) => {
                  const open = expandedIndex === index;
                  return (
                    <div
                      className={`persona-example-card ${open ? "is-open" : ""}`}
                      key={`persona-example-${index}`}
                    >
                      <div className="persona-example-bar">
                        <button
                          type="button"
                          className="persona-example-toggle"
                          aria-expanded={open}
                          onClick={() => setExpandedIndex(open ? null : index)}
                        >
                          {open ? (
                            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                          )}
                          <span className="persona-example-index numeric">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <span className="persona-example-scene">
                            {example.scene || "未命名场景"}
                          </span>
                          {!open && (
                            <span className="persona-example-preview">{example.assistant}</span>
                          )}
                        </button>
                        <Button
                          variant="ghost"
                          iconOnly
                          aria-label={`删除片段 ${index + 1}`}
                          onClick={() => removeExample(index)}
                        >
                          <Trash2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        </Button>
                      </div>

                      {open && (
                        <div className="persona-example-body">
                          <div className="persona-two-col">
                            <Input
                              label="场景"
                              value={example.scene}
                              maxLength={60}
                              required
                              onChange={(event) =>
                                updateExample(index, { scene: event.target.value })
                              }
                            />
                            <Input
                              label="用户消息"
                              value={example.user}
                              maxLength={400}
                              required
                              onChange={(event) =>
                                updateExample(index, { user: event.target.value })
                              }
                            />
                          </div>
                          <Textarea
                            label="角色回复示例"
                            rows={2}
                            value={example.assistant}
                            maxLength={1200}
                            required
                            onChange={(event) =>
                              updateExample(index, { assistant: event.target.value })
                            }
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="settings-group">
        <div className="persona-section-head">
          <div className="persona-head-left">
            <h3>流式完整片段（可选）</h3>
            <Checkbox
              label="启用"
              checked={segment.enabled}
              onChange={(event) => onChangeSegment({ ...segment, enabled: event.target.checked })}
            />
          </div>
        </div>
        {segment.enabled && (
          <div className="compact-stack">
            <div className="persona-two-col">
              <Input
                label="起始符"
                value={segment.startDelimiter}
                maxLength={24}
                required
                onChange={(event) =>
                  onChangeSegment({ ...segment, startDelimiter: event.target.value })
                }
              />
              <Input
                label="终止符"
                value={segment.endDelimiter}
                maxLength={24}
                required
                onChange={(event) =>
                  onChangeSegment({ ...segment, endDelimiter: event.target.value })
                }
              />
            </div>
            <Checkbox
              label="闭合一段后立即拆分为独立气泡投递到连接器"
              checked={segment.splitDeliveries}
              onChange={(event) =>
                onChangeSegment({ ...segment, splitDeliveries: event.target.checked })
              }
            />
          </div>
        )}
      </div>
    </>
  );
}
