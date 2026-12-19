type Page = readonly [
  title: string,
  url: string,
  tags: string | readonly string[],
  summary: string,
  toolGroup?: string,
];

const sources: readonly [publisher: string, aliases: readonly string[], pages: readonly Page[]][] =
  [
    [
      "OpenAI",
      ["GPT", "ChatGPT", "Codex"],
      [
        [
          "OpenAI API Docs",
          "https://developers.openai.com/api/docs",
          "文档",
          "API 指南、端点与 SDK。",
        ],
        [
          "OpenAI API Models",
          "https://developers.openai.com/api/docs/models",
          "模型",
          "模型目录、上下文窗口、能力和支持的端点。",
        ],
        [
          "OpenAI API Pricing",
          "https://developers.openai.com/api/docs/pricing",
          "价格",
          "模型与工具的 API 价格。",
        ],
        [
          "OpenAI API Changelog",
          "https://developers.openai.com/api/docs/changelog",
          "变更日志",
          "API、工具和模型变更。",
        ],
        [
          "OpenAI Status",
          "https://status.openai.com/",
          "状态",
          "ChatGPT、Codex 与 API 的实时状态和事故。",
        ],
      ],
    ],
    [
      "Anthropic",
      ["Claude", "Claude Code", "Sonnet", "Opus", "Haiku"],
      [
        [
          "Claude Platform Docs",
          "https://platform.claude.com/docs/en/home",
          "文档",
          "Claude API、SDK 和工具使用。",
        ],
        [
          "Claude Models Overview",
          "https://platform.claude.com/docs/en/models/overview",
          "模型",
          "模型目录、限额、上下文与能力。",
        ],
        [
          "Claude API Pricing",
          "https://platform.claude.com/docs/en/about-claude/pricing",
          "价格",
          "API 输入、输出、缓存及批处理价格。",
        ],
        [
          "Claude API Release Notes",
          "https://platform.claude.com/docs/en/release-notes/overview",
          "变更日志",
          "Claude API 与模型更新。",
        ],
        [
          "Claude Status",
          "https://status.claude.com/",
          "状态",
          "Claude、Claude Code 和 API 的实时状态与事故。",
        ],
      ],
    ],
    [
      "DeepSeek",
      ["DeepSeek Chat", "DeepSeek Reasoner", "DeepSeek V3", "DeepSeek R1", "深度求索"],
      [
        ["DeepSeek API Docs", "https://api-docs.deepseek.com/", "文档", "API 快速开始和接口参考。"],
        [
          "DeepSeek Models & Pricing",
          "https://api-docs.deepseek.com/quick_start/pricing/",
          ["模型", "价格"],
          "API 模型名称、上下文窗口、限额和价格。",
        ],
        [
          "DeepSeek API Updates",
          "https://api-docs.deepseek.com/updates/",
          "变更日志",
          "API 和模型更新公告。",
        ],
        [
          "DeepSeek Status",
          "https://status.deepseek.com/",
          "状态",
          "DeepSeek 网页、应用和 API 的实时状态与事故。",
        ],
      ],
    ],
    [
      "Google",
      ["Gemini", "DeepMind", "Google AI Studio"],
      [
        [
          "Gemini API Docs",
          "https://aistudio.google.com/docs",
          "文档",
          "Gemini Developer API、SDK 和工具。",
        ],
        [
          "Gemini API Models",
          "https://aistudio.google.com/docs/models",
          "模型",
          "Gemini 模型目录、能力和限制。",
        ],
        [
          "Gemini API Pricing",
          "https://aistudio.google.com/docs/pricing",
          "价格",
          "Gemini Developer API 免费层和用量价格。",
        ],
        [
          "Gemini API Changelog",
          "https://aistudio.google.com/docs/changelog",
          "变更日志",
          "Gemini Developer API 和模型更新。",
        ],
        [
          "Vertex AI Model Docs",
          "https://docs.cloud.google.com/gemini/platform/models/google-models",
          "模型",
          "Google Cloud 上的模型目录，包括 Vertex AI。",
        ],
        [
          "Gemini API & AI Studio Status",
          "https://aistudio.google.com/status",
          "状态",
          "Gemini Developer API 和 Google AI Studio 的实时状态与事故。",
        ],
        [
          "Google Cloud Status",
          "https://status.cloud.google.com/",
          "状态",
          "Google Cloud 服务和区域事故，包含 Vertex AI；以页面列出的产品范围为准。",
        ],
      ],
    ],
    [
      "xAI",
      ["Grok", "x.ai"],
      [
        [
          "Grok API Docs",
          "https://docs.grok.com/overview",
          "文档",
          "Grok API、SDK、工具调用和接口参考。",
        ],
        [
          "Grok Models & Pricing",
          "https://docs.grok.com/developers/models",
          ["模型", "价格"],
          "Grok 模型、上下文窗口、能力与 API 价格。",
        ],
        [
          "Grok API Release Notes",
          "https://docs.grok.com/developers/release-notes",
          "变更日志",
          "Grok API 功能与模型更新。",
        ],
        ["Grok Status", "https://status.x.ai/", "状态", "Grok API 和应用的实时状态与事故。"],
        [
          "Grok Live Status Data",
          "https://data.x.ai/status/summary.json",
          "状态",
          "状态页公开的实时 JSON，包含总体状态、组件与事故；网页正文无法读取时使用。",
        ],
      ],
    ],
    [
      "Microsoft",
      [],
      [
        [
          "C# Documentation",
          "https://learn.microsoft.com/en-us/dotnet/csharp/",
          "文档",
          "C# 语言参考、编程指南、版本与兼容性。",
        ],
        [
          ".NET Documentation",
          "https://learn.microsoft.com/en-us/dotnet/",
          "文档",
          ".NET SDK、运行时、库和开发指南。",
        ],
        [
          ".NET Releases",
          "https://github.com/dotnet/sdk/releases",
          "变更日志",
          ".NET SDK 发布记录。",
        ],
        [
          "Azure Documentation",
          "https://learn.microsoft.com/en-us/azure/",
          "文档",
          "Microsoft Azure 云服务文档。",
        ],
        [
          "Microsoft Foundry Model Docs",
          "https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/models-sold-directly-by-azure",
          "模型",
          "Azure 直接提供的模型，包括 Azure OpenAI 模型。",
        ],
        [
          "Azure Status",
          "https://azure.status.microsoft/en-us/status/",
          "状态",
          "Azure 云服务和区域的公共实时状态。",
        ],
      ],
    ],
    [
      "Cloudflare",
      [],
      [
        [
          "Cloudflare Developer Docs",
          "https://developers.cloudflare.com/",
          "文档",
          "Cloudflare 产品文档，包括 Workers、Pages、R2 和 AI Gateway。",
        ],
        [
          "Cloudflare Workers AI Models",
          "https://developers.cloudflare.com/workers-ai/models/",
          "模型",
          "Workers AI 支持的模型、示例和规格。",
        ],
        [
          "Cloudflare Developer Changelog",
          "https://developers.cloudflare.com/changelog/",
          "变更日志",
          "Cloudflare 产品与开发平台更新。",
        ],
        [
          "Cloudflare Status",
          "https://www.cloudflarestatus.com/",
          "状态",
          "Cloudflare 服务的实时状态、维护和事故。",
        ],
      ],
    ],
    [
      "OpenCode",
      ["OpenCode Zen", "OpenCode Console"],
      [
        [
          "OpenCode Docs",
          "https://opencode.ai/docs/",
          "文档",
          "配置、CLI、MCP、Agent 和插件文档。",
        ],
        [
          "OpenCode V2 MCP Servers",
          "https://opencode.ai/docs/mcp-servers",
          "文档",
          "MCP 配置结构、远程 OAuth、本地服务器、权限与连接方式。",
        ],
        [
          "OpenCode Providers",
          "https://opencode.ai/docs/providers",
          "文档",
          "模型、供应商与 API 接入配置。",
        ],
        [
          "OpenCode Changelog",
          "https://opencode.ai/changelog",
          "变更日志",
          "OpenCode 功能和版本更新。",
        ],
        [
          "OpenCode Status",
          "https://status.opencode.ai/",
          "状态",
          "OpenCode Console 与托管模型推理的实时状态和事故。",
        ],
      ],
    ],
    [
      "Avalonia",
      ["AvaloniaUI", "Avalonia UI", "AXAML"],
      [
        [
          "Avalonia Docs",
          "https://docs.avaloniaui.net/docs/welcome",
          "文档",
          "Avalonia .NET UI 框架、AXAML、控件、样式、绑定和 MVVM。",
          "mcp.avalonia",
        ],
        [
          "Avalonia API Reference",
          "https://docs.avaloniaui.net/api",
          "文档",
          "Avalonia 官方 API 参考：类、属性、方法与事件。",
          "mcp.avalonia",
        ],
        [
          "Avalonia Compiled Bindings",
          "https://docs.avaloniaui.net/docs/data-binding/compiled-bindings",
          "文档",
          "Avalonia 编译绑定、x:DataType、x:CompileBindings 和 CompiledBinding。",
          "mcp.avalonia",
        ],
        [
          "Avalonia Build MCP",
          "https://docs.avaloniaui.net/tools/ai-tools/build-mcp",
          "文档",
          "Avalonia 官方文档查找工具与配置指南。",
          "mcp.avalonia",
        ],
        [
          "Avalonia Blog",
          "https://avaloniaui.net/blog",
          "资讯",
          "Avalonia 官方公告、产品资讯与工程文章。",
        ],
        [
          "Avalonia Releases",
          "https://github.com/AvaloniaUI/Avalonia/releases",
          "变更日志",
          "Avalonia 稳定版和预览版的发行说明。",
        ],
      ],
    ],
    [
      "GitHub",
      ["Copilot"],
      [
        [
          "GitHub Docs",
          "https://docs.github.com/en",
          "文档",
          "GitHub、Actions、Copilot 和 API 文档。",
        ],
        [
          "GitHub Copilot Supported Models",
          "https://docs.github.com/en/copilot/reference/ai-models/supported-models",
          "模型",
          "Copilot 支持的模型、客户端与计划适用范围。",
        ],
        [
          "GitHub Changelog",
          "https://blog.github.com/changelog/",
          "变更日志",
          "GitHub 产品和 Copilot 更新。",
        ],
        [
          "GitHub Status",
          "https://www.githubstatus.com/",
          "状态",
          "GitHub、Actions、Copilot 和 API 的实时状态与事故。",
        ],
      ],
    ],
  ];

export const officialKnowledge = JSON.stringify(
  sources.flatMap(([publisher, aliases, pages]) =>
    pages.map(([title, url, tags, summary, toolGroup]) => ({
      publisher,
      aliases: aliases.join(" "),
      title,
      url,
      summary,
      toolGroup,
      tags: [publisher, ...(typeof tags === "string" ? [tags] : tags)],
    })),
  ),
);
