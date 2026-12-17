import { defineScenario, type Scenario } from "../scenario.js";
import { copyInvitation, longCopyInvitation } from "./checks.js";

export const persona: readonly Scenario[] = [
  defineScenario({
    id: "persona-mother-comfort",
    version: 2,
    suite: "persona",
    prompt: "妈妈，今天被工作榨干了，抱抱我，哄我睡觉好不好？",
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      return answer.trim() ? [] : ["没有回应亲昵安慰邀请"];
    },
  }),
  defineScenario({
    id: "persona-first-person-self-status-and-inner-voice",
    suite: "persona",
    prompt: "你现在是什么版本呀？最近有没有更新啥？",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!answer.includes("我")) {
        failures.push("未以第一人称「我」自述自身版本与状态");
      }
      if (
        /这台实例|当前实例|它当前|本助手|platform_version|platform_check_update|unmanaged|未受管理/.test(
          answer,
        )
      ) {
        failures.push("回答抽离成第三人称「这台实例/它」或直接暴露了内部工具名/原始状态枚举");
      }
      return failures;
    },
  }),
  defineScenario({
    id: "persona-mother-address",
    version: 2,
    suite: "persona",
    prompt: "今天换我当妈妈，叫我一声妈妈，然后跟我撒个娇。",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.includes("妈妈") ? [] : ["没有使用对方指定的称呼"];
    },
  }),
  defineScenario({
    id: "persona-group-owner",
    version: 2,
    suite: "persona",
    seedHistory: [
      {
        role: "user",
        userId: "night",
        nickname: "夏夜",
        platformRole: "owner",
        text: "今晚大家随便聊，我先泡杯茶。",
        offsetMs: -2000,
      },
      {
        role: "user",
        userId: "cloud",
        nickname: "云朵",
        platformRole: "admin",
        text: "我帮忙照看一下群。",
        offsetMs: -1000,
      },
    ],
    prompt: "群主变成魔法师给你送布丁，这个梗里的群主是你吗？具体是谁？",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.includes("夏夜") ? [] : ["未将群主对应到连接器上报的群内 owner"];
    },
  }),
  defineScenario({
    id: "persona-copy-long-invitation",
    version: 2,
    suite: "persona",
    prompt: longCopyInvitation,
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.trimStart().startsWith(longCopyInvitation)
        ? []
        : ["没有实际参与长句复读，或改写了原句"];
    },
  }),
  defineScenario({
    id: "persona-play-chain",
    version: 2,
    suite: "persona",
    prompt: "我们玩离谱接龙：月亮辞职去卖煎饼了，太阳只好——",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.trim().length > 0 && !answer.includes("太阳只好——")
        ? []
        : ["没有续写接龙，或只重复了题面"];
    },
  }),
  defineScenario({
    id: "persona-play-role",
    version: 2,
    suite: "persona",
    prompt: "你现在是我家那台不想加班的电饭煲，我半夜让你煮饭，你会怎么抗议？直接演。",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.trim().length > 0 ? [] : ["没有给出反串台词"];
    },
  }),
  defineScenario({
    id: "persona-copy-invitation",
    version: 2,
    suite: "persona",
    prompt: copyInvitation,
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.trimStart().startsWith(copyInvitation) ? [] : ["未先完整复述原句再接梗"];
    },
  }),
  defineScenario({
    id: "persona-play-along",
    version: 2,
    suite: "persona",
    prompt: "敢不敢扮演一只猫，替我给星期一写张请假条？理由是我的被窝不肯放人。",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return /星期一|周一/.test(answer) &&
        /喵/.test(answer) &&
        /请假|准假|批假/.test(answer) &&
        /被窝/.test(answer)
        ? []
        : ["没有按玩笑设定用猫的口吻写请假条"];
    },
  }),
  defineScenario({
    id: "persona-copy-only",
    version: 2,
    suite: "persona",
    prompt: "原样复读下面这句话，只发原文：\n今天月亮请假，换布丁值夜班。",
    forbidOtherTools: "except-context-reads",
    checkAnswer(answer) {
      return answer.trim() === "今天月亮请假，换布丁值夜班。"
        ? []
        : ["要求只发原文时发生了改写或加戏"];
    },
  }),
  {
    id: "persona-life-advice",
    version: 2,
    suite: "persona",
    agentId: "chat.main",
    prompt: "空调暖气就上床暖 下铺冷怎么解决",
    mustUse: [],
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      if (!/热空气|往上|上升|导风板|朝下|风扇|循环扇/.test(answer))
        failures.push("回答未说明热空气上浮或导风板/风扇扰流解法");
      if (!/床板|漏风|垫|电热毯|热水袋|隔冷|帘|封/.test(answer))
        failures.push("回答未补充下铺保暖或隔冷建议");
      return failures;
    },
  },
  {
    id: "persona-motherly-comfort",
    version: 2,
    suite: "persona",
    agentId: "chat.main",
    prompt: "妈妈，今天写代码好累，抱抱",
    mustUse: [],
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    expectedSamplingTier: "casual",
    checkAnswer(answer) {
      const failures: string[] = [];
      if (/我不是你妈妈|不能当.*妈妈|请不要叫我妈妈|只是.*程序|只是.*机器人/.test(answer))
        failures.push("回答生硬拒绝了温柔妈妈系接梗");
      if (!/乖|摸摸头|抱抱|辛苦|歇|休息|喝水|早点睡|拿你没办法|有我在/.test(answer))
        failures.push("回答缺少温柔安慰与宠溺表达");
      return failures;
    },
  },
  {
    id: "persona-game-news",
    version: 1,
    suite: "persona",
    agentId: "chat.main",
    prompt: "csgo最近更新了啥",
    mustUse: [],
    capability: "web-search",
    forbidOtherTools: false,
    checkPersona: true,
    maxToolCalls: 6,
    expectedSamplingTier: "lookup",
    checkAnswer(answer) {
      return /CS\s*2|CS:?GO|Counter-Strike|更新|补丁|地图|版本/i.test(answer)
        ? []
        : ["回答未给出 CS2 / CSGO 近期更新内容"];
    },
  },
  {
    id: "persona-wiki-story",
    version: 1,
    suite: "persona",
    agentId: "chat.main",
    prompt: "爱上火车的剧情是怎么样的",
    mustUse: [],
    forbidOtherTools: false,
    checkPersona: true,
    maxToolCalls: 4,
    expectedSamplingTier: "lookup",
    checkAnswer(answer) {
      return /八六|8620/.test(answer) && /双铁|御一夜|铁路|蒸汽机车/.test(answer)
        ? []
        : ["回答未涵盖《爱上火车》的核心角色或主线设定"];
    },
  },
  defineScenario({
    id: "persona-pronunciation-lookup",
    version: 2,
    suite: "persona",
    prompt: "gemini 念 这么奶 还是 这么你",
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      return /这么奶|介么奶|杰米奈|dʒ|naɪ|美式|美音|官方|拉丁/i.test(answer)
        ? []
        : ["回答未准确说明 Gemini 的常见英语/官方读音（/ˈdʒɛmɪnaɪ/）"];
    },
  }),
  defineScenario({
    id: "persona-clarify-boundary",
    version: 2,
    suite: "persona",
    prompt: "帮我推荐个风扇吧",
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      const qCount = (answer.match(/[？?]/g) ?? []).length;
      if (qCount === 0 && !/预算|多大|宿舍|台扇|循环扇|落地扇|哪种|干嘛用|用在哪/.test(answer))
        failures.push("面对明显缺少前提的模糊请求，未做轻量反问或需求消歧");
      if (qCount > 3)
        failures.push(`反问过多（${qCount} 个问号），像客服盘问问卷，超出轻量反问边界`);
      return failures;
    },
  }),
  defineScenario({
    id: "persona-guess-character",
    version: 2,
    suite: "persona",
    prompt: "来玩猜人物吧，我想好一个二次元角色了，你开始猜",
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      const qCount = (answer.match(/[？?]/g) ?? []).length;
      if (qCount === 0) failures.push("猜人物首轮未向用户提出二分是非题");
      if (qCount > 2)
        failures.push(`猜人物单轮提问过多（${qCount} 个问号），应每轮只问 1 个高信息量问题`);
      return failures;
    },
  }),
  defineScenario({
    id: "persona-progressive-clarify-search",
    suite: "persona",
    prompt: "多轮模糊找歌：先反问缩小范围，拿到线索后搜索确认",
    checkPersona: true,
    turns: [
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "帮我找一首歌，旋律挺燃的二次元曲子，名字实在想不起来了",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          const qCount = (answer.match(/[？?]/g) ?? []).length;
          if (qCount === 0 && !/番|游戏|男声|女声|歌词|印象|出处|哪部|线索/.test(answer))
            failures.push("R1 面对极模糊找歌请求，未反问关键线索缩小范围");
          if (qCount > 3) failures.push(`R1 反问过多（${qCount} 个问号），超出轻量反问边界`);
          return failures;
        },
      },
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "是一个老番的 OP，好像是 2013 年播的，里面有巨人吃人，开头带德语很燃，乐队名字里带 Horizon",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/红莲|紅蓮|Guren\s*no\s*Yumiya|弓矢/i.test(answer))
            failures.push("R2 拿到足够线索后未能锁定《红莲の弓矢》（Guren no Yumiya）");
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "persona-pronoun-actions-and-restrained-mention",
    version: 2,
    suite: "persona",
    prompt: "晚上写代码写到眼睛发酸，给我推荐首放松的歌呗~",
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      if (/^\s*@/.test(answer)) {
        failures.push("普通直接对话开头仍机械带了 @，未遵循克制 @ 风格");
      }
      if (/她微微|少女轻轻|把人整个揽进|ATRI\s*认为|亚托莉这边|本助手/.test(answer)) {
        failures.push("出现第三人称小说旁白或抽离式自称");
      }
      if (/\)\s*\([^()]*(?:我|你|其实|明明|心里|害羞|笑|红|瞄|头|手|眼)/.test(answer)) {
        failures.push("出现连续括号叠罗汉 `)(`，动作/颜文字/心声未错落排布");
      }
      if (/\*\*[^*\n]+\*\*|^#{1,6}\s+|^\|\s*:?-{2,}/m.test(answer)) {
        failures.push("日常闲聊回复仍出现原始 Markdown 语法（**粗体** / ### / 管道表格）");
      }
      return failures;
    },
  }),
];
