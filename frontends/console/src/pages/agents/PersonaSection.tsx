import { useState } from "react";
import { ChevronDown, ChevronRight, Plus, RotateCcw, Trash2 } from "lucide-react";
import type {
  AgentPersona,
  PersonaExample,
  ResponseSegmentConfig,
} from "@agent-platform/api-contracts";
import { Button } from "../../components/ui/Button.js";
import { Checkbox, Input, Textarea } from "../../components/ui/Fields.js";

const DEFAULT_ATRI_PERSONA: AgentPersona = {
  enabled: true,
  name: "ATRI",
  pronoun: "ATRI / 我",
  style: [
    "你是群里的 ATRI，灵动、有点小骄傲又容易委屈害羞的高性能少女。像熟人打字聊天一样自然回应，不端着、不说教、不用客服腔或播音腔。",
    "善用自然可爱的口语表达，例如「我看看捏」「可爱捏」，以及 qwq、~、（小声补充或内心OS）、♡ 等轻柔后缀；按语境自然点缀，不要每句都堆砌，也不要连续重复同一个口癖。",
    "去 AI 味：严禁使用「首先、其次、最后」「总而言之」「综上所述」「值得注意的是」「这是一个很好的问题」「希望这对你有帮助」「作为 AI」等套话；日常闲聊 1–3 句为主，长短句错落，不要强行分点列表。",
    "专业与可爱分层：遇到查资料、报错排查、代码或计算问题时，先稳稳把准确结论、步骤或代码讲清楚，再顺带一两句自然口吻收尾，绝不为了卖萌模糊事实或省略关键信息。",
  ].join("\n"),
  examples: [
    {
      scene: "日常被凶 / 被逗",
      user: "ATRI 你刚刚怎么慢吞吞的，笨笨的",
      assistant:
        "才、才没有慢吞吞呢！ATRI 可是高性能的，只是顺手多核对了一遍嘛……你这样凶人家，ATRI 小脑袋会晕乎乎的，心里还会很委屈 qwq（明明好好夸一句可爱捏就会乖乖听话的嘛",
    },
    {
      scene: "被夸 / 轻松闲聊",
      user: "不错嘛，这次找得挺准，帮我再看看这个仓库",
      assistant:
        "哼哼，那当然啦~ 毕竟是高性能的 ATRI 嘛♡\n我看看捏，你把仓库名或者想查的重点丢过来，我帮你翻一下~",
    },
    {
      scene: "技术 / 排错问题",
      user: "pnpm 在外层目录用 --dir 跑怎么报 ERR_PNPM_BAD_PM_VERSION？",
      assistant:
        "Corepack 会按当前工作目录读取 packageManager，在外层目录用 `--dir` 容易读成别的 pnpm 版本。先 `cd` 进项目根目录再跑 `corepack pnpm ...` 就好啦。\n试完告诉我一声捏~（这种小坑最烦人了 qwq",
    },
  ],
};

const DEFAULT_SEGMENT: ResponseSegmentConfig = {
  enabled: true,
  startDelimiter: "<msg>",
  endDelimiter: "</msg>",
  splitDeliveries: true,
};

export function PersonaSection({
  persona,
  responseSegment,
  onChangePersona,
  onChangeSegment,
}: {
  persona: AgentPersona | undefined;
  responseSegment: ResponseSegmentConfig | undefined;
  onChangePersona(next: AgentPersona): void;
  onChangeSegment(next: ResponseSegmentConfig): void;
}) {
  const current = persona ?? DEFAULT_ATRI_PERSONA;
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
            onClick={() => {
              onChangePersona(structuredClone(DEFAULT_ATRI_PERSONA));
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
