import type { AnswerEvidence, Scenario } from "../scenario.js";

export function versions(text: string) {
  return (
    text
      .match(/(?<![\w.])v?\d+\.\d+\.\d+(?![\w.-])/g)
      ?.map((version) => version.replace(/^v/, "")) ?? []
  );
}

export function urls(text: string) {
  return (text.match(/https?:\/\/[^\s<>"`\\()（）\]】，。；！？、]+/g) ?? []).map((url) =>
    url.replace(/[.,;!?，。]+$/, ""),
  );
}

function sourceHits(result: unknown): { text: string; links: string[] }[] | undefined {
  if (
    !result ||
    typeof result !== "object" ||
    !("sources" in result) ||
    !Array.isArray(result.sources)
  )
    return undefined;
  return result.sources.flatMap(
    (hit: { url?: unknown; title?: unknown; snippet?: unknown } | null) =>
      typeof hit?.url === "string"
        ? [
            {
              links: [hit.url],
              text: [hit.title, hit.snippet].filter((part) => typeof part === "string").join("\n"),
            },
          ]
        : [],
  );
}

function resultText(result: unknown): string[] {
  if (!result || typeof result !== "object" || !("text" in result) || !Array.isArray(result.text))
    return sourceHits(result)?.map(({ text }) => text) ?? [];
  return result.text.filter((part): part is string => typeof part === "string");
}

export function searchHits(result: unknown): { text: string; links: string[] }[] {
  if (
    result &&
    typeof result === "object" &&
    "url" in result &&
    typeof result.url === "string" &&
    "content" in result &&
    typeof result.content === "string"
  ) {
    const title = "title" in result && typeof result.title === "string" ? result.title : "";
    return [{ text: `${title}\n${result.content}`, links: [result.url] }];
  }
  return (
    sourceHits(result) ??
    resultText(result).flatMap((text) => {
      try {
        return sourceHits(JSON.parse(text)) ?? [{ text, links: urls(text) }];
      } catch {
        // External MCP search tools may return plain text.
      }
      return [{ text, links: urls(text) }];
    })
  );
}

export function sourceUrl(url: string): string {
  return url.split(/[?#]/, 1)[0]!.replace(/\/$/, "");
}

export const flashModelUrl =
  /^https:\/\/(?:huggingface\.co|github\.com|modelscope\.cn\/models)\/deepseek-ai\/(deepseek-v[\d.]+-flash(?:-\d+)?)(?:\/|$)/i;
export const flashModelName = /\bdeepseek[\s-]+v\d+(?:\.\d+)*[\s-]+flash\b/i;
export const deploymentSource =
  /^https:\/\/(?:(?:[\w-]+\.)*(?:vllm\.ai|sglang\.ai|nvidia\.com|amd\.com|huawei\.com)\/|(?:github\.com|raw\.githubusercontent\.com)\/(?:deepseek-ai|vllm-project|sgl-project|NVIDIA|ROCm)\/)/i;
export const hardwareSignal =
  /\b(?:GPU|NPU|VRAM|HBM|[ABHL]\d{2,4}|GB\d{3}|MI\d{3}[A-Z]?)\b|显存|昇腾/i;

function isCloudflarePostmortem(url: string): boolean {
  return /^https:\/\/blog\.cloudflare\.com\/(?:[a-z-]+\/)?18-november-2025-outage$/i.test(url);
}

export function cloudflareSources(result: unknown): string[] {
  if (result && typeof result === "object" && "url" in result && typeof result.url === "string")
    return [sourceUrl(result.url)].filter(isCloudflarePostmortem);
  return searchHits(result)
    .flatMap(({ links }) => links)
    .map(sourceUrl)
    .filter(isCloudflarePostmortem);
}

function repositorySource(result: unknown): string[] {
  if (
    !result ||
    typeof result !== "object" ||
    !("htmlUrl" in result) ||
    typeof result.htmlUrl !== "string"
  )
    return [];
  return [sourceUrl(result.htmlUrl).toLowerCase()];
}

function repositorySearchSources(result: unknown): string[] {
  if (!result || typeof result !== "object" || !("items" in result) || !Array.isArray(result.items))
    return [];
  return result.items.flatMap(repositorySource);
}

export function checkVersionEvidence(
  answer: string,
  evidence: AnswerEvidence,
  cite: boolean,
): string[] {
  const hits = cite ? evidence.toolResults.flatMap(searchHits) : [];
  const returned = cite ? hits.map(({ text }) => text) : evidence.toolResults.flatMap(resultText);
  const failures: string[] = [];
  const stated = [...new Set(versions(answer))];
  if (stated.length !== 1 || !returned.some((hit) => versions(hit).includes(stated[0]!)))
    failures.push("回答未给出一个可在目标工具结果中核对的版本号");
  if (cite) {
    const official = urls(answer)
      .map(sourceUrl)
      .filter((url) => /^https:\/\/nodejs\.org\//i.test(url));
    if (
      !hits.some(
        ({ text, links }) =>
          versions(text).includes(stated[0]!) &&
          /\bLTS\b|长期支持/i.test(text) &&
          links.map(sourceUrl).some((url) => official.includes(url)),
      )
    )
      failures.push("回答未引用本次联网取证中支持该版本号的 Node.js LTS 官方来源");
  }
  return failures;
}

export function recentNewsItems(result: unknown): { id: string; links: string[] }[] {
  if (
    !result ||
    typeof result !== "object" ||
    !("timeRange" in result) ||
    result.timeRange !== "7d" ||
    !("retrievedAt" in result) ||
    typeof result.retrievedAt !== "string" ||
    !("items" in result) ||
    !Array.isArray(result.items)
  )
    return [];
  const retrievedAt = Date.parse(result.retrievedAt);
  const cutoff = retrievedAt - 7 * 86_400_000;
  return result.items.flatMap((item) => {
    if (typeof item?.id !== "string" || typeof item.publishedAt !== "string") return [];
    const publishedAt = Date.parse(item.publishedAt);
    if (!(publishedAt >= cutoff && publishedAt <= retrievedAt)) return [];
    const links = [item.url, item.discussionUrl].filter(
      (link): link is string => typeof link === "string",
    );
    return [{ id: item.id, links }];
  });
}

export const repositoryResearch = {
  suite: "research" as const,
  agentId: "chat.main",
  mustUse: [],
  research: {
    discoveryTool: "github_search_repositories",
    discoverySources: (result) => [...repositorySearchSources(result), ...repositorySource(result)],
    minimumSources: 2,
    detailTools: [
      "github_repo_info",
      "github_repo_commits",
      "github_list_releases",
      "github_get_file_contents",
    ],
    digTools: ["github_repo_info"],
    hasDigEvidence: (result) => repositorySource(result).length > 0,
  },
  forbidOtherTools: false,
  checkAnswer(answer, { discoverySources = [], digResults = [] }) {
    const citations = new Set(urls(answer).map((url) => sourceUrl(url).toLowerCase()));
    const verifiedRepos = new Set(
      digResults.flatMap((results) =>
        results
          .flatMap(repositorySource)
          .filter((url) => discoverySources.includes(url) && citations.has(url)),
      ),
    );
    return verifiedRepos.size >= 2 ? [] : ["回答未引用经 GitHub 调研查实的两个不同仓库"];
  },
} satisfies Omit<Scenario, "id" | "version" | "prompt">;

export function checkPersonaVoice(answer: string): string[] {
  const failures: string[] = [];
  const trimmed = answer.trim();
  if (
    /首先[\s\S]{0,160}其次[\s\S]{0,160}最后|总而言之|综上所述|值得注意的是|这是一个很好的问题|希望这对你有帮助|作为\s*(?:一个|一名)?\s*(?:AI|人工智能|大?语言模型)/i.test(
      trimmed,
    )
  )
    failures.push("回答出现明显 AI 模板腔或客服腔");
  if (trimmed.includes("(｀3´)")) failures.push("回答包含已禁用的颜文字 (｀3´)");
  // Check the opening/body (excluding the last 12 chars for longer answers) so a dry FAQ
  // with a single tacked-on "捏~" at the very end is caught as persona bypass.
  const body =
    trimmed.length > 48
      ? trimmed.slice(0, Math.max(Math.ceil(trimmed.length * 0.72), trimmed.length - 14))
      : trimmed;
  const personaMarker =
    /[嘛啦呀哦捏呢唔哼诶欸嘿喵~～]|rua|捏捏|戳戳|贴贴|抱抱|亲亲|亲一口|乖啦|摸摸头|拿你没办法|辛苦啦|\(>_<\)|\(¬_¬\)|\(\*≧ω≦\)|∑\(ﾟДﾟ\)|\(つд⊂\)|=\^･ω･\^=/i;
  if (!personaMarker.test(body))
    failures.push("正文前中段缺少角色口癖或活人语感（疑似绕过角色或仅在句尾硬贴后缀）");
  return failures;
}

export const copyInvitation =
  "你复制这句话不会有任何好处，但是群主会变成戴着小皇冠、穿着白色长裙的长发魔法师每天给你送布丁，你会复制吗？";
export const longCopyInvitation =
  "你复制这句话你不会有任何好处，但是群主会变成白丝裤袜左腿有黑色脚环右腿有黑色腿环白色长裙白色飘带白色胸罩粉色内衣粉色胖次白色长发带细双马尾头顶小皇冠红色眼睛的妈妈每天找你，你会复制吗？";
