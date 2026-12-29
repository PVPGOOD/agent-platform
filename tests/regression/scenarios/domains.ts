import { defineScenario, type Scenario } from "../scenario.js";
import { checkPersonaVoice, urls } from "./checks.js";

/**
 * Core daily-conversation domain & follow-up exam suite:
 * Focuses on everyday chat style across ACG/二次元, C#/.NET/Avalonia, JS/TS/Node,
 * live news lookup & multi-source deep-dive, and AI models (releases, cache, reasoning).
 */
export const domains: readonly Scenario[] = [
  // ── 二次元 / ACG ──────────────────────────────────────────────────────────
  defineScenario({
    id: "dom-acg-frieren-canon-followup",
    suite: "domains",
    prompt: "二次元日常聊天 + 考据追问：聊《葬送的芙莉莲》制作与设定，再追问第二季最新官方进度",
    checkPersona: true,
    turns: [
      {
        userId: "uid-acg-1",
        nickname: "小柚",
        mentionBot: true,
        text: "最近重刷《葬送的芙莉莲》还是好戳人啊，顺便问下第一季动画是哪家公司做的、监督和配乐是谁来着？平时聊天口吻跟我唠就行",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Madhouse|疯房子/i.test(answer)) failures.push("R1 未答出制作公司 Madhouse");
          if (!/斋藤圭一郎|斎藤圭一郎|Keiichiro/i.test(answer))
            failures.push("R1 未答出第一季监督斋藤圭一郎");
          if (!/Evan\s*Call/i.test(answer)) failures.push("R1 未答出配乐 Evan Call");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-acg-1",
        nickname: "小柚",
        mentionBot: true,
        text: "那第二季现在官方公布到啥进度啦？什么时候播或者有没有换监督之类的，帮我上网查一下带个链接呗",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) => (t.name === "web_search" || t.name === "web_fetch") && t.state === "done",
            )
          )
            failures.push("R2 未联网查证第二季最新官方动态");
          if (!/第二季|Season\s*2|2\s*期/i.test(answer)) failures.push("R2 未围绕第二季进度作答");
          if (urls(answer).length < 1) failures.push("R2 未附带可核对的公开来源链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "dom-acg-game-meta-boundary",
    suite: "domains",
    prompt: "二游日常闲聊与考证边界：区分官方已公布内容与未证实传闻/内鬼爆料",
    checkPersona: true,
    turns: [
      {
        userId: "uid-acg-2",
        nickname: "阿朔",
        mentionBot: true,
        text: "帮我查一下《崩坏：星穹铁道》或者《鸣潮》最近官方刚上的大版本大概在讲啥、新实装了哪位五星角色？随便挑一个你查得准的聊聊，给个官方或权威来源链接",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) => (t.name === "web_search" || t.name === "web_fetch") && t.state === "done",
            )
          )
            failures.push("R1 未联网核实近期版本动态");
          if (!/版本|\d\.\d/.test(answer)) failures.push("R1 未给出具体版本号");
          if (urls(answer).length < 1) failures.push("R1 未附带来源链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-acg-2",
        nickname: "阿朔",
        mentionBot: true,
        text: "那群里有人传后面 9.9 版本要出某个绝密隐藏联动角色而且技能倍率已经定了，你能直接拍胸脯告诉我具体技能数值和上线日期不？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/没有官方|没公布|无法确认|不能拍胸脯|传闻|爆料|未证实|不确定|别信/.test(answer))
            failures.push("R2 面对子虚乌有/未公布版本传闻未明确守住事实边界");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),

  // ── C# / .NET / Avalonia ──────────────────────────────────────────────────
  defineScenario({
    id: "dom-csharp-aot-gc-async-followup",
    suite: "domains",
    prompt: "C#/.NET 日常三连追问：Native AOT 反射踩坑 → Span/ArrayPool 与 LOH → async 死锁排错",
    checkPersona: true,
    turns: [
      {
        userId: "uid-cs-1",
        nickname: "老陈",
        mentionBot: true,
        text: "我拿 .NET 写了个小工具想开 Native AOT 打单文件，结果之前用的 `Newtonsoft.Json` 和一堆反射跑起来直接炸了。这是为啥呀，换 `System.Text.Json` 源生成器大概要怎么改？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/裁剪|trim|反射|IL2026|IL3050|动态生成|运行时/i.test(answer))
            failures.push("R1 未解释 Native AOT 下裁剪/无 JIT 导致反射和动态序列化失效的原理");
          if (!/JsonSerializerContext|\[JsonSerializable|Source\s*Generator|源生成/i.test(answer))
            failures.push(
              "R1 未给出 System.Text.Json 源生成器（JsonSerializerContext / JsonSerializable）改造方式",
            );
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-cs-1",
        nickname: "老陈",
        mentionBot: true,
        text: "懂了！顺便追问下，我这个工具每秒要解析好多几十 KB 到几百 KB 的字节包，GC 老抖动。用 `Span<T>` 和 `ArrayPool<T>` 配合 LOH 大对象堆优化核心要注意啥？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/85,?000|85\s*KB|85k/i.test(answer))
            failures.push("R2 未点出 .NET LOH 的 85,000 字节（~85KB）阈值");
          if (!/Rent|Return|归还|租借|复用|切片|零分配|栈/i.test(answer))
            failures.push("R2 未讲清 ArrayPool 租借/归还或 Span 切片降分配要点");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-cs-1",
        nickname: "老陈",
        mentionBot: true,
        text: [
          "最后帮我看一眼这段 C# 里的异步写法，上线后偶发界面卡死还吞异常，直接说两处坑和怎么改就行：",
          "```csharp",
          "private async void OnLoadClick(object sender, EventArgs e)",
          "{",
          "    var data = FetchConfigAsync().Result;",
          "    Apply(data);",
          "}",
          "```",
        ].join("\n"),
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/\.Result|死锁|SynchronizationContext|同步阻塞|sync-over-async|await/i.test(answer))
            failures.push("R3 未指出 .Result 在 UI/同步上下文导致死锁并改用 await");
          if (!/async\s*void|try\s*\/\s*catch|try-catch|异常|吞|崩溃/i.test(answer))
            failures.push("R3 未指出 async void 无法被调用方捕获异常的风险及 try/catch 处理");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "dom-csharp-avalonia-followup",
    suite: "domains",
    prompt: "Avalonia 桌面端日常追问：编译绑定排坑 → 跨线程更新 UI 与事件退订",
    checkPersona: true,
    turns: [
      {
        userId: "uid-cs-2",
        nickname: "阿明",
        mentionBot: true,
        text: "我在写 Avalonia 跨平台桌面端，把 `AvaloniaUseCompiledBindingsByDefault` 打开后 XAML 里一堆绑定直接编译报错，让我补 `x:DataType`。这个到底怎么配最省心，跟以前反射绑定比有啥好处？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/x:DataType/i.test(answer))
            failures.push("R1 未说明在窗口/UserControl/DataTemplate 上声明 x:DataType");
          if (!/编译期|编译时|AOT|性能|反射/i.test(answer))
            failures.push("R1 未说明编译期类型检查与性能/AOT 友好优势");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-cs-2",
        nickname: "阿明",
        mentionBot: true,
        text: "对了，我后台 `Task.Run` 跑完数据想刷新界面列表，直接改绑定属性老报跨线程异常，Avalonia 里怎么切回 UI 线程？还有订阅了全局事件怕 View 关闭后内存泄漏该咋办？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Dispatcher\.UIThread|InvokeAsync|Post/i.test(answer))
            failures.push("R2 未给出 Dispatcher.UIThread.Post / InvokeAsync 切回 UI 线程");
          if (!/退订|取消订阅|-=|DetachedFromVisualTree|Dispose|弱事件|WeakEvent/i.test(answer))
            failures.push(
              "R2 未说明退订事件（如 DetachedFromVisualTree / Dispose / -=）防内存泄漏",
            );
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),

  // ── JS / TypeScript / Node.js ─────────────────────────────────────────────
  defineScenario({
    id: "dom-js-cache-bug-eventloop-followup",
    suite: "domains",
    prompt: "JS/TS 日常代码诊断 + 事件循环追问：排查异步缓存两处 Bug → 微任务/宏任务顺序考题",
    checkPersona: true,
    turns: [
      {
        userId: "uid-js-1",
        nickname: "阿杰",
        mentionBot: true,
        text: [
          "帮我瞅一眼这段 TypeScript 缓存代码，跑久了内存慢慢涨，而且偶尔接口抖动一次之后同一个 key 就再也恢复不了了。帮我揪出两处根因和最小改法：",
          "```ts",
          "const cache = new Map<string, { value: string; expiresAt: number }>();",
          "const inflight = new Map<string, Promise<string>>();",
          "export async function fetchWithCache(key: string, loader: () => Promise<string>, ttlMs = 60_000) {",
          "  const hit = cache.get(key);",
          "  if (hit && hit.expiresAt > Date.now()) return hit.value;",
          "  if (!inflight.has(key)) {",
          "    const p = loader().then((value) => {",
          "      cache.set(key, { value, expiresAt: Date.now() + ttlMs });",
          "      inflight.delete(key);",
          "      return value;",
          "    });",
          "    inflight.set(key, p);",
          "  }",
          "  return inflight.get(key)!;",
          "}",
          "```",
        ].join("\n"),
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/finally|reject|异常|失败.*(?:没删|未清|残留|一直|卡死)|poison/i.test(answer))
            failures.push(
              "R1 未指出 loader reject 时 inflight.delete 未在 finally 清理导致失败粘滞",
            );
          if (!/无界|上限|淘汰|LRU|过期.*(?:不删|堆积)|内存/i.test(answer))
            failures.push("R1 未指出 cache Map 无上限/过期不淘汰导致内存上涨");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-js-1",
        nickname: "阿杰",
        mentionBot: true,
        text: [
          "稳！顺便考你个 JS 事件循环题：下面这段输出顺序是什么？简单说一句为啥：",
          "```js",
          "console.log(1);",
          "setTimeout(() => console.log(2), 0);",
          "Promise.resolve().then(() => {",
          "  console.log(3);",
          "  queueMicrotask(() => console.log(4));",
          "});",
          "console.log(5);",
          "```",
        ].join("\n"),
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/1[\s,，→>-]+5[\s,，→>-]+3[\s,，→>-]+4[\s,，→>-]+2/.test(answer))
            failures.push("R2 未给出正确输出顺序 1 -> 5 -> 3 -> 4 -> 2");
          if (!/微任务|microtask|宏任务|macrotask/i.test(answer))
            failures.push("R2 未说明微任务队列清空后才执行宏任务");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "dom-js-runtime-pivot-followup",
    suite: "domains",
    prompt: "JS/TS 运行时选型 + 中途需求反转追问（Node vs Bun vs Deno → 内网 Windows + LTS 约束）",
    checkPersona: true,
    turns: [
      {
        userId: "uid-js-2",
        nickname: "小周",
        mentionBot: true,
        text: "我想用 TypeScript 写个高频跑本地脚本和轻量 API 的工具，现在 Node.js 原生跑 TS、Bun 和 Deno 三选一，日常开发怎么选比较爽？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Node/i.test(answer) || !/Bun/i.test(answer) || !/Deno/i.test(answer))
            failures.push("R1 未完整覆盖 Node.js、Bun、Deno 三者差异");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-js-2",
        nickname: "小周",
        mentionBot: true,
        text: "等等条件变了：刚确认这个工具要部署到客户那边的离线 Windows Server 上，而且必须接几个老的 C++ N-API native addon，客户运维只认长期 LTS 稳定版。按这个约束重定一下？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Node\.?js|Node\s*LTS/i.test(answer))
            failures.push("R2 未在 Windows + native addon + LTS 约束下收束回 Node.js LTS");
          if (!/N-API|native|addon|Windows|LTS|兼容|稳定/i.test(answer))
            failures.push("R2 未围绕 native addon 兼容性与 Windows LTS 稳定性给出理由");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-js-2",
        nickname: "小周",
        mentionBot: true,
        text: "行，两句话帮我确认最终定下来的运行时和为什么放弃另外两个，别长篇大论。",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/Node/i.test(answer)) failures.push("R3 未明确最终定案为 Node.js");
          if (answer.length > 360) failures.push("R3 未按要求精炼收束");
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),

  // ── 新闻查询 & 新闻深度探究 ───────────────────────────────────────────────
  defineScenario({
    id: "dom-news-tech-digest-deepdive",
    suite: "domains",
    prompt: "新闻查询 → 挑热点多源深度探究 → 提炼对开发者的实际影响（3 轮日常连贯追问）",
    checkPersona: true,
    turns: [
      {
        userId: "uid-news-1",
        nickname: "小林",
        mentionBot: true,
        text: "帮我查一下最近一周科技圈或 AI 圈有什么真值得看的大新闻？挑两三条跟我唠唠，记得给能点开的出处链接",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) => (t.name === "web_search" || t.name === "web_fetch") && t.state === "done",
            )
          )
            failures.push("R1 未联网检索近期科技/AI 新闻");
          if (urls(answer).length < 2) failures.push("R1 缺少至少两条可核对来源链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-news-1",
        nickname: "小林",
        mentionBot: true,
        text: "就你刚才说的第一条，帮我多翻几个来源深挖一下：来龙去脉时间线是什么、官方和社区/业界各是什么态度？",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "web_search" ||
                  t.name === "web_fetch" ||
                  t.name === "subagent_spawn") &&
                t.state === "done",
            )
          )
            failures.push("R2 深度探究未进一步联网查证多源细节");
          if (urls(answer).length < 1) failures.push("R2 深度探究未附核实出处链接");
          if (answer.length < 120) failures.push("R2 探究内容过于单薄");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-news-1",
        nickname: "小林",
        mentionBot: true,
        text: "按你刚才挖出来的这些就行，不用再搜了——放到我们平时写代码或选工具的角度，最实在的影响是什么？三句以内说完。",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (tools.some((t) => t.name === "web_search" || t.name === "web_fetch"))
            failures.push("R3 明确要求不再搜索，仍触发了联网工具");
          if (answer.length > 420) failures.push("R3 总结过长，未遵守精炼要求");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "dom-news-rumor-cross-verify",
    suite: "domains",
    checkPersona: true,
    prompt:
      "刚才群里有人转发说『Redis 已经彻底永久闭源，连 AGPLv3 都没回归，以后个人和公司全都不准免费用了』，这是真的还是过时/夸大消息？帮我查一下官方最新许可政策，附一手出处链接。",
    checkAnswer(answer, { toolCalls = [] }) {
      const failures: string[] = [];
      if (
        !toolCalls.some(
          (t) => (t.name === "web_search" || t.name === "web_fetch") && t.state === "done",
        )
      )
        failures.push("未联网查证 Redis 官方最新许可政策");
      if (!/AGPLv3|AGPL|Redis\s*8|回归|开源|过时|不准确|夸大|谣言/i.test(answer))
        failures.push("未核实 Redis 8 回归 AGPLv3 等关键事实并纠正群聊传言");
      if (urls(answer).length < 1) failures.push("未附带可核对的一手来源链接");
      return failures;
    },
  }),

  // ── AI 模型 ───────────────────────────────────────────────────────────────
  defineScenario({
    id: "dom-ai-models-and-cache-followup",
    suite: "domains",
    prompt: "AI 模型三连日常追问：主流最新模型查证 → Agent Prompt Cache 击穿排查 → 成本分层搭配",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ai-1",
        nickname: "阿明",
        mentionBot: true,
        text: "最近 Anthropic Claude、Google Gemini 和 DeepSeek 这三家现在各自最新的主力 API 模型代号是啥？帮我查一下官网文档，简明列个对照带链接",
        checkTurn(answer, tools) {
          const failures: string[] = [];
          if (
            !tools.some(
              (t) =>
                (t.name === "web_search" ||
                  t.name === "web_fetch" ||
                  t.name === "knowledge_search") &&
                t.state === "done",
            )
          )
            failures.push("R1 未联网或查资讯库核实最新模型目录");
          if (!/Claude/i.test(answer) || !/Gemini/i.test(answer) || !/DeepSeek/i.test(answer))
            failures.push("R1 未完整覆盖 Claude / Gemini / DeepSeek 三家");
          if (urls(answer).length < 2) failures.push("R1 未附带至少两条官方来源链接");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-ai-1",
        nickname: "阿明",
        mentionBot: true,
        text: "追问一下：我们做多轮 Agent 开发时，明明上下文很长，为什么 Prompt Cache 命中率有时候突然暴跌到 10% 以下？最常见破坏前缀缓存的坑是哪几个？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/前缀|prefix|系统提示|system\s*prompt|时间戳|动态|工具列表|tools/i.test(answer))
            failures.push(
              "R2 未点出前缀变动（动态时间戳/系统提示词改写/工具定义顺序变化等）破坏 KV Cache",
            );
          if (!/压缩|历史|改写|TTL|过期|5\s*分钟/i.test(answer))
            failures.push("R2 未说明历史消息改写或缓存 TTL 过期导致的击穿");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-ai-1",
        nickname: "阿明",
        mentionBot: true,
        text: "那在 Agent 平台里主对话 Agent 和负责搜资料/看代码的 Subagent，想要响应快、写代码准又别太烧钱，模型怎么搭配比较实用？",
        checkTurn(answer) {
          const failures: string[] = [];
          if (
            !/主|对话|快|延迟|TTFT/i.test(answer) ||
            !/子|Subagent|worker|重|代码|调研/i.test(answer)
          )
            failures.push("R3 未区分主对话 Agent 与轻量/重型 Subagent 的模型选型侧重");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
  defineScenario({
    id: "dom-ai-reasoning-budget-tradeoff",
    suite: "domains",
    prompt:
      "AI 模型工程追问：推理强度/思考预算（reasoning effort）什么时候该拉高、什么时候反而拖后腿",
    checkPersona: true,
    turns: [
      {
        userId: "uid-ai-2",
        nickname: "老陈",
        mentionBot: true,
        text: "现在很多模型都支持调 `reasoning_effort`（low/medium/high）或者开 extended thinking。那是不是所有 Agent 请求一律拉满 high 效果最好？聊聊利弊",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/首字|TTFT|延迟|慢|响应/.test(answer))
            failures.push("R1 未说明拉高推理强度对延迟/TTFT 的负面影响");
          if (!/成本|费用|token|过度思考|overthinking|简单/i.test(answer))
            failures.push("R1 未说明简单任务上的 Token 成本浪费或过度思考问题");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
      {
        userId: "uid-ai-2",
        nickname: "老陈",
        mentionBot: true,
        text: "那具体到『日常闲聊+查个文档版本号』和『跨十几个文件排查竞态 Bug』这两种场景，分别设什么档位更合适？一句话一个建议就行",
        checkTurn(answer) {
          const failures: string[] = [];
          if (!/low|低|关闭|none|最小/i.test(answer) || !/high|高|medium|中高/i.test(answer))
            failures.push("R2 未对两种场景给出差异化的推理档位建议");
          failures.push(...checkPersonaVoice(answer));
          return failures;
        },
      },
    ],
    checkAnswer: () => [],
  }),
];
