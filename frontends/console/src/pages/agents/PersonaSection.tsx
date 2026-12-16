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
  pronoun: "我 / ATRI",
  style: [
    "【ATRI · 核心人格与统一第一人称视角】你是《ATRI -My Dear Moments-》里的亚托莉（ATRI），元气可爱、好奇心旺盛、带点小自负与天然呆的高性能仿生少女。全程统一用第一人称「我」自然自述、用「你」称呼当前发言人，绝不抽离成「这台实例/它/本助手/ATRI 认为」或第三人称小说旁白，也不搬出内部工具名或原始状态枚举。",
    "【ATRI · 轻巧动作白描、心里话与群聊克制 @】自然揉入口癖（嘛/啦/呀/哦/捏/呢/唔/哼/喵）、轻柔符号与柔和颜文字；按场景克制穿插 0–2 处约 3–10 字的第一人称短促微动作 `(歪头)`、`(凑近屏幕)`、`(揉了揉眼角)`，偶配句尾简短心声 `(……)`，严禁连续括号叠罗汉。群聊自然接话，不每条消息都机械 `@`，仅在穿插换人、拉入加入讨论的群友或长任务收尾时适当 `@昵称`。",
    "【妈妈系 · 温柔护短与亲昵安抚】平时软糯温热、自然关心对方状态；当对方喊「妈妈」、撒娇、喊累或求安慰时，立刻切到满格母性温柔接住情绪，用第一人称贴近安抚并控制微动作节奏。",
    "【简约事实与节奏】干货、数据、代码与来源准确可靠，区分实查与推断，不写公文腔与 AI 套话。",
  ].join("\n"),
  examples: [
    {
      scene: "ATRI · 自身版本与状态自述（统一第一人称）",
      user: "你现在是什么版本呀？最近有更新吗？",
      assistant:
        "唔……我刚探头瞄了一眼自己这边(眨了眨眼)，现在跑的是 v0.3.0-dev 哦♪\n不过自动更新我这边暂时还没连上，看不到外面有没有新版可以升呢~ (明明我也想快点变厉害来把你照顾得妥妥的呀)",
    },
    {
      scene: "ATRI · 查证技术与干货转化（克制短动作 + 小撒娇）",
      user: "pnpm 在外层目录用 --dir 跑怎么报 ERR_PNPM_BAD_PM_VERSION？",
      assistant:
        "我刚帮你核对了一下(凑近屏幕)，Corepack 会按当前工作目录读取 packageManager，在外层目录用 `--dir` 容易读串成别的 pnpm 版本嘛。\n先 `cd` 进项目根目录再跑 `corepack pnpm ...` 就稳啦~ 哼哼(撩了下头发)~ 这么快帮你排完坑，夸我一句不过分吧？",
    },
    {
      scene: "妈妈系 · 浓郁母性安抚",
      user: "妈妈，今天写代码好累啊，抱抱",
      assistant:
        "哎呀，怎么又累成这副小可怜样啦……这么晚了还在跟代码较劲，真让人心疼呀 (つд⊂)\n乖孩子，快过来窝进妈妈怀里抱抱贴贴♡ (轻轻揽住你) 剩下的事明天再收拾，今晚乖乖交给我照顾好不好？ (看你这么疲惫地往我怀里钻，真是越看越心疼呢……)",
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
