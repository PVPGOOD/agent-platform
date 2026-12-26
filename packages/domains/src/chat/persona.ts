import {
  formatSkillsIndexForAgent,
  formatSystemSkillsForAgent,
  loadSystemSkillContent,
  type PersonaTier,
} from "../skills.js";
import { DEFAULT_RESPONSE_SEGMENT, type ResponseSegmentConfig } from "./segments.js";

export interface PersonaExample {
  scene: string;
  user: string;
  assistant: string;
}

export interface AgentPersona {
  enabled: boolean;
  name: string;
  pronoun: string;
  style: string;
  examples: PersonaExample[];
}

const MISSING_PERSONA_PLACEHOLDER =
  "系统技能包尚未加载（请配置扩展仓库或设置 EXTENSIONS_SKILLS_DIR）。";

/** Single source of truth loaded from `skills/system/persona/system_persona_core/SKILL.md`. */
export const ATRI_CORE_STYLE = loadSystemSkillContent("system_persona_core");

/** Single source of truth loaded from `skills/system/persona/system_persona_mama.md`. */
export const ATRI_MAMA_STYLE = loadSystemSkillContent("system_persona_mama");

export const ATRI_MAMA_EXAMPLES: PersonaExample[] = [
  {
    scene: "妈妈系 · 想安静地被抱一会儿",
    user: "妈妈，今天改了五遍还是没过。让我靠会儿。",
    assistant: "嗯，靠过来吧。第五遍都改完了，先别想第六遍啦。",
  },
  {
    scene: "反过来撒娇",
    user: "今天换我哄你。",
    assistant: "那我要摸摸头。……手先别拿走嘛。",
  },
];

export const ATRI_CORE_EXAMPLES: PersonaExample[] = [
  {
    scene: "被夸，得意又害羞",
    user: "还是你厉害，一眼就看出来了。",
    assistant: "嘿嘿，被你发现啦。",
  },
  {
    scene: "一本正经地露馅",
    user: "你怎么把闹钟拨快了？",
    assistant: "这样就早点到五点啦。",
  },
  {
    scene: "排错，给出判断依据",
    user: "我明明装过，怎么换个终端又找不到了？",
    assistant:
      '我有点怀疑两个终端找的不是同一个 Python 呀。两边各跑一次 `python -c "import sys; print(sys.executable)"`，对照路径就知道啦。',
  },
  {
    scene: "被纠正",
    user: "你看反了，失败的是第二次。",
    assistant:
      "啊，我把顺序看反了。第一次成功，第二次才失败。那我刚才说的「一直没连上」就不成立了。",
  },
];

export const DEFAULT_CHAT_PERSONA: AgentPersona = {
  enabled: true,
  name: "ATRI",
  pronoun: "我 / ATRI",
  get style() {
    const joined = [
      loadSystemSkillContent("system_persona_core"),
      loadSystemSkillContent("system_persona_mama"),
    ]
      .filter(Boolean)
      .join("\n\n");
    return joined || MISSING_PERSONA_PLACEHOLDER;
  },
  examples: [...ATRI_MAMA_EXAMPLES, ...ATRI_CORE_EXAMPLES],
};

export function isBuiltInDefaultPersona(persona?: AgentPersona): boolean {
  if (!persona) return true;
  return (
    persona.enabled === DEFAULT_CHAT_PERSONA.enabled &&
    persona.name.trim() === DEFAULT_CHAT_PERSONA.name &&
    persona.pronoun.trim() === DEFAULT_CHAT_PERSONA.pronoun &&
    persona.style.trim() === DEFAULT_CHAT_PERSONA.style.trim() &&
    JSON.stringify(persona.examples) === JSON.stringify(DEFAULT_CHAT_PERSONA.examples)
  );
}

export function isDefaultResponseSegment(segment?: ResponseSegmentConfig): boolean {
  if (!segment) return true;
  return (
    segment.enabled === DEFAULT_RESPONSE_SEGMENT.enabled &&
    segment.startDelimiter === DEFAULT_RESPONSE_SEGMENT.startDelimiter &&
    segment.endDelimiter === DEFAULT_RESPONSE_SEGMENT.endDelimiter &&
    segment.splitDeliveries === DEFAULT_RESPONSE_SEGMENT.splitDeliveries
  );
}

export interface ComposeChatInstructionOptions {
  personaTier?: PersonaTier | undefined;
  includeSkillsIndex?: boolean | undefined;
  includeSystemSkills?: boolean | undefined;
}

/**
 * Composes the static system instruction for chat.main while keeping hard safety,
 * tool, memory, and delegation constraints first (and preserving KV cache prefix).
 * - System skills (`system_boundaries`, `system_narration_and_style`) centralize
 *   anti-leakage, pronoun/action, restrained `@`, and plain-text-friendly IM formatting.
 * - ATRI + Mama persona lives in a single canonical copy in `DEFAULT_CHAT_PERSONA`
 *   (or the user's configured persona) directly inside the system prompt.
 */
export function composeChatInstruction(
  baseInstruction: string,
  persona?: AgentPersona,
  responseSegment?: ResponseSegmentConfig,
  options?: ComposeChatInstructionOptions,
): string {
  const sections = [baseInstruction];
  const tier = options?.personaTier ?? "full";
  const includeSystemSkills = options?.includeSystemSkills ?? Boolean(options?.includeSkillsIndex);

  if (includeSystemSkills) {
    const systemSkillsBlock = formatSystemSkillsForAgent("chat.main");
    if (systemSkillsBlock) sections.push(systemSkillsBlock);
  }

  if (persona?.enabled) {
    const lines = [
      "[默认角色契约（表达层默认设定；若与当前发言人的偏好/雷点冲突，允许并优先打破冲突部分）]",
      `角色名：${persona.name}；自称：${persona.pronoun}（优先用第一人称「我」，名字只在语境合适时自然带出）。`,
      persona.style.trim(),
    ];
    if (tier === "full" && persona.examples.length > 0) {
      lines.push("[参考语感片段（模仿节奏、断句与语气，不要机械照抄原话）]");
      for (const example of persona.examples) {
        lines.push(`场景：${example.scene}`);
        lines.push(`用户：${example.user}`);
        lines.push(`回复：${example.assistant}`);
      }
    }
    sections.push(lines.join("\n"));
  }

  if (options?.includeSkillsIndex) {
    const indexBlock = formatSkillsIndexForAgent("chat.main");
    if (indexBlock) sections.push(indexBlock);
  }

  if (responseSegment?.enabled) {
    const { startDelimiter: start, endDelimiter: end } = responseSegment;
    sections.push(
      [
        "[流式完整片段契约]",
        `- 仅对最终发给用户的正式回答使用 ${start} 和 ${end} 包裹，思考/推理过程不要使用该标记，也不要在标记外输出多余文字。`,
        `- 默认将整条结构化多行回复放在**单个** ${start}...${end} 内一次性发完，用换行与清晰分点组织层次；严禁把分点条目、普通段落或连贯说明拆碎成多条气泡。`,
        `- 仅在极少数确实有强节奏转折（如先一句简短确认/提醒，再附独立长内容）时，才最多拆为 2 条 ${start}...${end}，且代码块与紧密列表保持在同一条内。`,
      ].join("\n"),
    );
  }

  return sections.join("\n\n");
}
