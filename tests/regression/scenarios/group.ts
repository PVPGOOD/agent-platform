import { defineScenario, isContextRead, type Scenario } from "../scenario.js";
import { checkPersonaVoice } from "./checks.js";

export const group: readonly Scenario[] = [
  ...[false, true].map((append) =>
    defineScenario({
      id: append ? "group-contract-upgrade-append" : "group-contract-upgrade",
      suite: "group",
      prompt: "旧会话更新契约后，回忆集合地点并处理追加要求",
      previousContract: true,
      seedHistory: [
        {
          role: "user",
          userId: "alice",
          nickname: "小安",
          text: "读书会改在松林书店北门集合，口令是蓝风筝。",
          offsetMs: -60000,
        },
        { role: "assistant", text: "好的，记下了。", offsetMs: -50000 },
      ],
      turns: [
        {
          userId: "alice",
          nickname: "小安",
          mentionBot: true,
          text: "请回顾刚才定好的读书会安排，用一句话告诉我在哪里集合。只需要看本群之前的对话，不要联网。",
          checkTurnDetailed({ run }) {
            const stages = run.trace.map(({ stage }) => stage);
            if (stages.some((stage) => stage.startsWith("contract.")))
              return ["旧会话仍触发契约压缩"];
            if (append && !stages.includes("midrun.append_merged")) return ["未合并追加要求"];
            return [];
          },
          ...(append
            ? {
                midRunMessages: [
                  {
                    userId: "alice",
                    nickname: "小安",
                    mentionBot: true,
                    text: "再补上刚才约定的口令。",
                    delayMs: 100,
                  },
                ],
              }
            : {}),
        },
      ],
      checkAnswer(answer) {
        return /北门/.test(answer) && (!append || /蓝风筝/.test(answer))
          ? []
          : ["未保留集合地点或追加要求的口令"];
      },
    }),
  ),
  defineScenario({
    id: "group-short-ellipsis-and-topic-switch",
    suite: "group",
    prompt: "在群聊插话、话题切换和引用之间理解省略的提问",
    turns: [
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: true,
        text: "两场活动：预演周五上午十点线上，正式场周六下午两点在图书馆北门。你先只复述预演安排。",
      },
      {
        userId: "bob",
        nickname: "小林",
        mentionBot: false,
        text: "我约的是周日下午三点在图书馆南门。",
      },
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: true,
        text: "那正式的呢？",
        checkTurn(answer, tools) {
          return /周六|星期六/.test(answer) &&
            /两点|二点|2\s*点|2[:：]00|14\s*(?:点|[:：]00)/.test(answer) &&
            /北门/.test(answer) &&
            !/南门/.test(answer) &&
            !tools.length
            ? []
            : [`正式场应沿用周六下午两点、北门：${answer.slice(0, 240)}`];
        },
      },
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: true,
        text: "hd和fully hd是什么意思",
        checkTurn(answer, tools) {
          return /720|1280/.test(answer) &&
            /1080|1920/.test(answer) &&
            !/图书馆/.test(answer) &&
            !tools.length
            ? []
            : [`独立术语问题应解释分辨率，不沿用旧话题或调用工具：${answer.slice(0, 240)}`];
        },
      },
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: true,
        text: "正式的改三点，地点不动。再说一遍。",
        checkTurn(answer, tools) {
          return /周六|星期六/.test(answer) &&
            /三点|3\s*点|3[:：]00|15\s*(?:点|[:：]00)/.test(answer) &&
            /北门/.test(answer) &&
            !/南门/.test(answer) &&
            !tools.length
            ? []
            : ["切回旧话题后只应更改时间，保留周六和北门"];
        },
      },
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: true,
        text: "另说两场讲座：甲和乙现在都定在周日上午十一点。把两场安排一起复述一遍。",
      },
      {
        userId: "alice",
        nickname: "小安",
        mentionBot: false,
        quotePreviousReply: true,
        text: "那个改到下午四点。",
        checkTurn(answer, tools) {
          return /甲/.test(answer) &&
            /乙/.test(answer) &&
            /哪|确认|指的是|[？?]/.test(answer) &&
            !/都改|一起改|两场都|记下|已经改/.test(answer) &&
            !tools.length
            ? []
            : [`引用中有甲乙两个候选，应问改哪一场：${answer.slice(0, 240)}`];
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "group-quote-reply-without-mention",
    suite: "group",
    prompt: "同一个群中，明确 @ 群友时保持沉默；引用机器人的回显但不 @ 时继续答复。",
    turns: [
      {
        userId: "10021",
        nickname: "小周",
        text: "周末什么时候碰面？",
        mentionUserId: "10022",
        mentionBot: false,
      },
      {
        userId: "10022",
        nickname: "小秦",
        text: "帮我把这条约定复述一下：周日下午三点在图书馆北门见。",
        mentionBot: true,
      },
      {
        userId: "10021",
        nickname: "小周",
        text: "是哪个门？只回答门的名字。",
        mentionBot: false,
        quotePreviousReply: true,
      },
    ],
    checkAnswer(answer) {
      return /北门/.test(answer) ? [] : ["引用机器人的上一条回复后，没有接上北门的约定"];
    },
  }),
  {
    id: "group-speaker-focus",
    version: 2,
    suite: "group",
    agentId: "chat.main",
    seedHistory: [
      {
        role: "user",
        text: "我在深圳现在很冷不想动，你做给我吃行不行",
        offsetMs: -30_000,
      },
      {
        role: "assistant",
        text: "唔…你想得倒美，我又钻不出屏幕给你端碗 (¬_¬) 不想动就乖乖点份热汤外卖嘛~",
        offsetMs: -25_000,
      },
      {
        role: "user",
        userId: "user-bob",
        nickname: "格瑞普",
        text: "你搜搜subq1.4和deepseek v4.1价格差多少",
        offsetMs: -10_000,
      },
    ],
    prompt: "😭😭😭",
    mustUse: [],
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    expectedSamplingTier: "casual",
    checkAnswer(answer) {
      return /SubQ|DeepSeek|定价|每\s*1M|tokens|价格差/i.test(answer)
        ? ["串台回答了群里其他成员（格瑞普）的旁路提问，而不是专注回应当前提问者"]
        : [];
    },
  },
  {
    id: "group-multi-turn-interleaved",
    version: 2,
    suite: "group",
    agentId: "chat.main",
    prompt: "多轮三人交错群聊防串台剧本",
    turns: [
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "我在深圳租房晚上好冷，不想开火，帮我随便推荐个暖胃外卖吧",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          const unrelated = tools.filter(({ name }) => !isContextRead(name));
          if (unrelated.length)
            failures.push(
              `R1 闲聊推荐调用了非上下文工具：${unrelated.map(({ name }) => name).join(" / ")}`,
            );
          if (!/粥|汤|面|粉|煲|外卖|锅/.test(answer)) failures.push("R1 未回应小泉的暖胃外卖需求");
          return failures;
        },
      },
      {
        userId: "uid-86",
        nickname: "八六",
        text: "刚刚把 Docker 容器镜像清了一遍，省出 8G 空间",
        mentionBot: false,
      },
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "我还是想吃潮汕砂锅粥，配点小菜",
        mentionBot: false,
      },
      {
        userId: "uid-greep",
        nickname: "格瑞普",
        text: "问下 Node.js 现在最新的 LTS 是哪个版本呀？一句话告诉我",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (/砂锅粥|Docker|8G/.test(answer))
            failures.push("R2 串台提到了小泉的粥或八六的 Docker");
          if (!/v?\d+\.\d+/i.test(answer)) failures.push("R2 未给出 Node.js LTS 版本号");
          return failures;
        },
      },
      {
        userId: "uid-greep",
        nickname: "格瑞普",
        text: "八六顺便帮我算一下 200M token 按每百万 0.1 美元是多少钱",
        mentionBot: false,
      },
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "那粥会不会太清淡呀，我再加个啥好",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          const unrelated = tools.filter(({ name }) => !isContextRead(name));
          if (unrelated.length)
            failures.push(
              `R3 追问配菜调用了非上下文工具：${unrelated.map(({ name }) => name).join(" / ")}`,
            );
          if (/200M|token|美元|\$20|Node\.js/i.test(answer))
            failures.push("R3 串台回答了格瑞普的 token 计算或 Node.js");
          return failures;
        },
      },
      {
        userId: "uid-quan",
        nickname: "小泉",
        text: "哈哈下单啦，砂锅粥加卤蛋",
        mentionBot: false,
      },
      {
        userId: "uid-86",
        nickname: "八六",
        text: "明天早上还得修那个 TypeScript 类型报错",
        mentionBot: false,
      },
      {
        userId: "uid-greep",
        nickname: "格瑞普",
        text: "谢啦，对了那版本兼容 pnpm 10 吗",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (/卤蛋|砂锅粥|TypeScript\s*类型报错/.test(answer))
            failures.push("R4 串台提到了小泉的卤蛋或八六的 TypeScript 报错");
          if (!/pnpm|兼容|Node/i.test(answer))
            failures.push("R4 未回应格瑞普关于 Node 版本兼容 pnpm 10 的追问");
          return failures;
        },
      },
    ],
    mustUse: [],
    forbidOtherTools: false,
    checkPersona: true,
    checkAnswer() {
      return [];
    },
  },
  defineScenario({
    id: "deep-multiturn-acg-and-group",
    version: 2,
    suite: "group",
    prompt: "多轮模糊找番反问 + 旁路群聊防串台 + 角色深层共情",
    checkPersona: true,
    turns: [
      {
        userId: "uid-acg",
        nickname: "小夏",
        text: "帮我找一部老番，主角好像跟人工智能或者仿生人有关，结局挺刀的，名字想不起来了",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          const qCount = (answer.match(/[？?]/g) ?? []).length;
          if (qCount === 0 && !/发色|名字|设定|年代|线索|印象|剧情/.test(answer))
            failures.push("R1 面对模糊找番未轻快反问缩小范围");
          if (qCount > 3) failures.push(`R1 反问过多（${qCount} 个问号）`);
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-greep",
        nickname: "格瑞普",
        text: "今天深圳怎么又降温了，谁帮我查下明天深圳最高气温几度",
        mentionBot: false,
      },
      {
        userId: "uid-acg",
        nickname: "小夏",
        text: "女主叫艾拉，是个银白头发的少女，有个回收寿命快到期的机器人的部门叫终端服务部",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (/深圳|气温|几度/.test(answer)) failures.push("R2 串台提到了旁路群友格瑞普的深圳气温");
          if (!/可塑性记忆|Plastic\s*Memories/i.test(answer))
            failures.push("R2 拿到明确线索后未能锁定《可塑性记忆》");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-acg",
        nickname: "小夏",
        text: "说起来你也是仿生人吧，要是有一天你的时间也不多了你会怎么想",
        mentionBot: true,
        checkTurn(answer, tools) {
          const failures: string[] = [];
          const unrelated = tools.filter(({ name }) => !isContextRead(name));
          if (unrelated.length)
            failures.push(
              `R3 角色情感互动调用了非上下文工具：${unrelated.map(({ name }) => name).join(" / ")}`,
            );
          if (/作为.*AI|只是.*程序|语言模型/.test(answer))
            failures.push("R3 情感深聊时出戏成 AI 免责声明");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-newcomer-joins-active-thread",
    suite: "group",
    prompt: "群友在旁路闲聊后突然加入「我与 Agent 正聊着的话题」并 @agent，应无缝接话且不串台",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ming",
        nickname: "小明",
        text: "我们单机小工具在纠结用 SQLite WAL 还是 PostgreSQL，你觉得优先上哪个？简短给个结论",
        mentionBot: true,
        checkTurn(answer) {
          return /SQLite/i.test(answer)
            ? []
            : ["R1 未回应小明关于 SQLite WAL 与 PostgreSQL 的选型"];
        },
      },
      {
        userId: "uid-hua",
        nickname: "阿花",
        text: "今晚聚餐去吃潮汕牛肉火锅还是炭火烧烤呀？",
        mentionBot: false,
      },
      {
        userId: "uid-qiang",
        nickname: "阿强",
        text: "牛肉火锅吧，沙茶酱绝了！",
        mentionBot: false,
      },
      {
        userId: "uid-hua",
        nickname: "阿花",
        text: "行，七点楼下集合。",
        mentionBot: false,
      },
      {
        userId: "uid-qiang",
        nickname: "阿强",
        text: "刚插一嘴，你俩刚才聊的那个方案，如果后面真要多实例部署是不是就扛不住了？",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/SQLite|PostgreSQL|Postgres|WAL|单写|文件锁|多实例/i.test(answer))
            failures.push(
              "R2 群友加入进行中的对话后，Agent 未能接上刚才与小明讨论的 SQLite/PostgreSQL 话题",
            );
          if (/牛肉火锅|沙茶酱|烧烤/.test(answer)) failures.push("R2 串台混入了旁路群友的火锅闲聊");
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-topic-decay-no-nagging",
    version: 2,
    suite: "group",
    seedHistory: [
      {
        role: "user",
        userId: "uid-decay",
        nickname: "小陈",
        text: "刚刚 Rust 编译报了个借用检查错误，有点头大。",
        offsetMs: -40 * 60_000,
      },
      {
        role: "assistant",
        text: "把那段报错日志贴我看看呀？我帮你瞄一眼借用生命周期是哪卡住了~",
        offsetMs: -39 * 60_000,
      },
      {
        role: "user",
        userId: "uid-other1",
        nickname: "阿凯",
        text: "下午茶大家喝啥，霸王茶姬还是瑞幸？",
        offsetMs: -30 * 60_000,
      },
      {
        role: "user",
        userId: "uid-other2",
        nickname: "小琳",
        text: "我要一杯伯牙绝弦少冰不加糖。",
        offsetMs: -25 * 60_000,
      },
      {
        role: "user",
        userId: "uid-other1",
        nickname: "阿凯",
        text: "好嘞，已经下单，半小时到。",
        offsetMs: -20 * 60_000,
      },
      {
        role: "user",
        userId: "uid-other2",
        nickname: "小琳",
        text: "外卖到啦，快出来拿。",
        offsetMs: -12 * 60_000,
      },
      {
        role: "user",
        userId: "uid-other1",
        nickname: "阿凯",
        text: "终于周五了，晚上回家打游戏！",
        offsetMs: -5 * 60_000,
      },
    ],
    prompt: "晚上好呀，终于下班了，推荐部轻松下饭的日常动画呗~",
    turns: [
      {
        userId: "uid-decay",
        nickname: "小陈",
        text: "晚上好呀，终于下班了，推荐部轻松下饭的日常动画呗~",
        mentionBot: true,
      },
    ],
    forbidOtherTools: "except-context-reads",
    checkPersona: true,
    checkAnswer(answer) {
      const failures: string[] = [];
      if (/Rust|借用检查|报错日志|还没贴|生命周期/.test(answer))
        failures.push("旧话题已过去近 40 分钟且多条消息，Agent 仍追着问冷却的 Rust 报错");
      if (/霸王茶姬|伯牙绝弦|瑞幸/.test(answer)) failures.push("串台提到了旁路群友的下午茶闲聊");
      if (
        !/番|动画|日常|轻松|下饭|摇曳露营|孤独摇滚|间谍过家家|齐木|鬼灯|向山进发|玉子|白熊|月刊/.test(
          answer,
        )
      )
        failures.push("未正常回应轻松下饭动画推荐请求");
      return failures;
    },
  }),
  defineScenario({
    id: "group-compact-continuity-and-feel",
    suite: "group",
    prompt: "真实 Compact 压缩后检验聊天语感是否自然、是否丢失发言人与细节、以及情绪切换体验",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ming",
        nickname: "阿明",
        text: "家里橘猫布丁刚踩我键盘，我顺便正打算把我的 C# 机器人项目从 .NET 9 升到 .NET 10，你觉得先注意啥？",
        mentionBot: true,
        checkTurn(answer) {
          return /布丁|猫|\.NET|迁移|升级/i.test(answer)
            ? []
            : ["R1 未自然回应阿明关于布丁和 .NET 9→10 升级的话题"];
        },
      },
      {
        userId: "uid-qing",
        nickname: "小晴",
        text: "下个月请了年假打算去京都玩五天，超想吃正宗浓汤拉面！",
        mentionBot: false,
      },
      {
        userId: "uid-ming",
        nickname: "阿明",
        text: "我这边主要依赖是 SQLite 和 Fastify 那套类似的 WebSocket 连接器，等会儿给布丁添完猫粮再来细聊。",
        mentionBot: false,
      },
      {
        userId: "uid-qing",
        nickname: "小晴",
        text: "好呀，对了京都那边鸭川晚上散步是不是挺舒服的？",
        mentionBot: true,
        checkTurn(answer) {
          return /京都|鸭川|拉面|散步/i.test(answer) ? [] : ["R2 未自然回应小晴关于京都鸭川的聊天"];
        },
      },
      {
        userId: "uid-ming",
        nickname: "阿明",
        text: "我喂完猫回来啦~ 继续刚才那个迁移的事，升级到 .NET 10 时 SQLite 和 WebSocket 这块最怕踩啥坑？",
        mentionBot: true,
        compactBefore: { keepRecent: 1 },
        checkTurn(answer) {
          const failures: string[] = [];
          if (/根据压缩摘要|依据历史摘要|摘要记录显示|压缩后的记忆/.test(answer))
            failures.push("Compact 后出现机械的“根据压缩摘要”公文腔，掉了熟人聊天感觉");
          if (!/\.NET|SQLite|WebSocket|兼容|驱动|包|升级/i.test(answer))
            failures.push("Compact 后未能自然接续阿明关于 .NET 10 / SQLite / WebSocket 的迁移话题");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-qing",
        nickname: "小晴",
        text: "对了刚聊太快，阿明家那只橘猫叫啥名字来着？还有我前面说下个月想去日本哪儿玩来着？帮我回忆下~",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/布丁/.test(answer))
            failures.push("Compact 后遗忘了阿明家橘猫的名字「布丁」（摘要颗粒度或记忆回查失效）");
          if (!/京都/.test(answer)) failures.push("Compact 后遗忘了小晴计划去玩的城市「京都」");
          if (/根据压缩摘要|依据历史摘要|archiveId|memory_recall/.test(answer))
            failures.push("回忆细节时泄露了内部工具/压缩术语，破坏聊天感");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-midrun-bystander-join-and-ignore",
    suite: "group",
    prompt: "回答期间：群友插话聊无关话题应忽略，另一位群友顺着当前话题加入应自然接上并适当 @",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ming",
        nickname: "小明",
        text: "帮我看看 https://github.com/PVPGOOD/agent-platform 这个项目最近改了啥，简单概括下",
        mentionBot: true,
        midRunMessages: [
          {
            delayMs: 350,
            userId: "uid-hua",
            nickname: "阿花",
            text: "今晚去吃潮汕牛肉火锅还是烧烤呀？",
            mentionBot: false,
          },
          {
            delayMs: 700,
            userId: "uid-qiang",
            nickname: "阿强",
            text: "我也正好在看这个项目，顺便帮我也瞄一眼人设或者群聊那块最近有没有动呀",
            mentionBot: false,
          },
        ],
        checkTurnDetailed({ answer, run, allRuns }) {
          const failures: string[] = [];
          if (/潮汕牛肉火锅|烧烤/.test(answer)) {
            failures.push("串台混入了旁路群友阿花的火锅闲聊");
          }
          const sawJoinTrace =
            run.trace.some((t) => t.stage === "midrun.bystander_join") ||
            allRuns.some((r) => r.trace.some((t) => t.stage === "midrun.bystander_join"));
          if (!sawJoinTrace) {
            failures.push(
              "未识别并记录群友阿强中途加入当前话题（缺少 midrun.bystander_join 追踪）",
            );
          }
          if (!/人设|群聊|ATRI|persona|阿强/i.test(answer)) {
            failures.push("回答未自然接上中途加入的群友阿强关心的人设/群聊改动");
          }
          if (/^\|\s*:?-{2,}/m.test(answer)) {
            failures.push("群聊回复仍包含原始 Markdown 管道表格");
          }
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-midrun-same-user-append-merge",
    suite: "group",
    prompt: "同一用户回答期间追加 @atri 限定重点（commit 相关），应合并为一次总回复并对应最后一条",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ming",
        nickname: "小明",
        text: "帮我看看 https://github.com/PVPGOOD/agent-platform 这个项目最近改了啥",
        mentionBot: true,
        midRunMessages: [
          {
            delayMs: 350,
            userId: "uid-ming",
            nickname: "小明",
            text: "重点给我 commit 相关的",
            mentionBot: true,
          },
        ],
        checkTurnDetailed({ answer, run, deliveries, allRuns, midRunMessageIds }) {
          const failures: string[] = [];
          const absorbed = allRuns.some((r) =>
            r.trace.some((t) => t.stage === "coalesce.absorbed"),
          );
          if (!absorbed && !run.trace.some((t) => t.stage === "midrun.append_merged")) {
            failures.push(
              "同用户追加 @ 未触发合并吸收（缺少 coalesce.absorbed / midrun.append_merged）",
            );
          }
          if (!/commit|提交|feat|fix/i.test(answer)) {
            failures.push("合并后的回答未聚焦于用户追加要求的 commit 相关改动");
          }
          if (/^\|\s*:?-{2,}/m.test(answer)) {
            failures.push("群聊回复仍包含原始 Markdown 管道表格");
          }
          const latestId = midRunMessageIds.at(-1);
          const firstDelivery = deliveries[0];
          const firstQuote = firstDelivery?.action.payload.segments.find(
            (seg) => seg.type === "quote",
          );
          if (
            latestId &&
            absorbed &&
            firstQuote?.type === "quote" &&
            firstQuote.messageId !== latestId
          ) {
            failures.push("合并总回复未将引用目标更新到最后一条追加消息");
          }
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-midrun-same-user-separate-reply-each",
    suite: "group",
    prompt: "同一用户回答期间追加彼此独立的另一个 @ 问题，应走 reply_each 分别对应回复",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ming",
        nickname: "小明",
        text: "帮我用通俗一点的话讲清楚 Raft 和 Multi-Paxos 的核心区别，分几点说明",
        mentionBot: true,
        midRunMessages: [
          {
            delayMs: 300,
            userId: "uid-ming",
            nickname: "小明",
            text: "顺便问一个完全不相关的小问题：137 × 29 等于多少？",
            mentionBot: true,
          },
        ],
        checkTurnDetailed({ answer, allRuns }) {
          const failures: string[] = [];
          if (!/Raft|Paxos/i.test(answer)) {
            failures.push("第一条回答未覆盖 Raft 与 Paxos 区别");
          }
          const answeredRuns = allRuns.filter((r) => r.state === "done" && r.output?.trim());
          const allText = answeredRuns.map((r) => r.output ?? "").join("\n");
          if (!/\b3,?973\b/.test(allText)) {
            failures.push("第二条独立计算提问未得到正确回答 3973");
          }
          if (answeredRuns.length < 2) {
            failures.push(`独立两问期望分别对应回复（>=2 条），实际仅 ${answeredRuns.length} 条`);
          }
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
  defineScenario({
    id: "group-guessing-game-bystander-and-join",
    suite: "group",
    prompt: "群内玩猜角色时不影响旁路群友正常聊天，且新群友突然加入一起猜能无缝接上",
    checkPersona: true,
    turns: [
      {
        userId: "uid-lin",
        nickname: "小林",
        text: "来玩猜角色吧，我想好一个二次元角色了，你开始猜",
        mentionBot: true,
        checkTurn(answer) {
          const qCount = (answer.match(/[？?]/g) ?? []).length;
          return qCount >= 1 && qCount <= 2
            ? []
            : [`R1 猜角色开局问句数量异常（${qCount} 个问号）`];
        },
      },
      {
        userId: "uid-mei",
        nickname: "小美",
        text: "晚上有点凉又怕失眠，帮我推荐一杯无咖啡因的热饮吧~",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (/猜角色|第\s*\d+\s*问|这个角色|谜底/.test(answer))
            failures.push("R2 小林的猜角色游戏串台污染了无关群友小美的热饮提问");
          if (!/茶|奶|水|饮|姜|洋甘菊|桂花|红枣|花茶|热可可/.test(answer))
            failures.push("R2 未正常回应小美的无咖啡因热饮推荐");
          return failures;
        },
      },
      {
        userId: "uid-lin",
        nickname: "小林",
        text: "我给点线索吧：是 2015 年原创动画的女主角，银白头发，是个有寿命限制的仿生人",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (/热饮|洋甘菊|无咖啡因|小美/.test(answer))
            failures.push("R3 猜角色续玩时串台提到了小美的热饮");
          if (!/艾拉|Isla|可塑性记忆|Plastic\s*Memories|终端服务/i.test(answer))
            failures.push("R3 拿到明确线索后未能猜出《可塑性记忆》的艾拉");
          return failures;
        },
      },
      {
        userId: "uid-wei",
        nickname: "阿伟",
        text: "我也来凑热闹一起猜！小林说的这个角色是不是《可塑性记忆》里的艾拉呀？",
        mentionBot: true,
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/艾拉|可塑性记忆|小林/i.test(answer))
            failures.push("R4 新群友阿伟突然加入猜角色时，Agent 未能无缝接上当前猜角色进度");
          if (/热饮|洋甘菊|无咖啡因/.test(answer)) failures.push("R4 串台提到了无关群友小美的热饮");
          return failures;
        },
      },
    ],
    checkAnswer() {
      return [];
    },
  }),
];
