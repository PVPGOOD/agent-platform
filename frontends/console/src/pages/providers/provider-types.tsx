import type { ProviderView } from "@agent-platform/api-contracts";
import { FlaskConical, Plug } from "lucide-react";
import { ModelBrandIcon } from "../../components/ModelBrandIcon.js";

type Presentation = { label: string; brand?: string; protocol: string };

export const providerTypes: Record<ProviderView["adapter"], Presentation> = {
  openai: { label: "OpenAI 官方", brand: "OpenAI / GPT", protocol: "Responses" },
  anthropic: { label: "Anthropic 官方", brand: "Anthropic / Claude", protocol: "Messages" },
  google: { label: "Google 官方", brand: "Google / Gemini", protocol: "GenAI" },
  deepseek: { label: "DeepSeek 官方", brand: "DeepSeek", protocol: "Chat Completions" },
  "openai-compatible": { label: "OpenAI 兼容网关", protocol: "Chat Completions" },
  mock: { label: "本地 Mock", protocol: "模拟接口" },
};

export function ProviderIcon({
  adapter,
  size = 14,
}: {
  adapter: ProviderView["adapter"];
  size?: number;
}) {
  const { brand } = providerTypes[adapter];
  if (brand) return <ModelBrandIcon group={brand} size={size} />;
  const Icon = adapter === "mock" ? FlaskConical : Plug;
  return <Icon size={size} strokeWidth={1.75} aria-hidden="true" />;
}
