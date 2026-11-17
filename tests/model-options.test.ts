import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelView, ProviderView } from "@agent-platform/api-contracts";
import { groupModelOptions, modelOptions } from "../frontends/console/src/lib/model-options.js";

test("shared model choices group by vendor and distinguish provider connections and tiers", () => {
  const catalogId = "anthropic/claude-sonnet-5-5";
  const base: ModelView = {
    id: "base",
    connectionId: "relay",
    name: "Claude Sonnet 5.5",
    remoteModelId: "claude-sonnet-5-5",
    contextWindow: 32768,
    revision: 1,
    metadata: { catalogId },
  };
  const high: ModelView = {
    ...base,
    id: "high",
    remoteModelId: `${base.remoteModelId}-high`,
    metadata: { catalogId, match: "base-model", effort: "high" },
  };
  const gemini: ModelView = {
    ...base,
    id: "gemini",
    connectionId: "disabled",
    name: "Gemini",
    remoteModelId: "gemini-test",
    metadata: { catalogId: "google/gemini-test" },
  };
  const provider: ProviderView = {
    id: "relay",
    name: "测试网关",
    adapter: "openai-compatible",
    enabled: true,
    hasCredential: true,
    revision: 1,
  };
  const alternate = { ...base, id: "alternate", connectionId: "backup" };
  const disabledProvider = { ...provider, id: "disabled", enabled: false };
  const options = modelOptions(
    [gemini, high, base, alternate],
    [provider, disabledProvider, { ...provider, id: "backup", name: "备用网关" }],
    "absent",
    { assignedIds: ["absent", "high"] },
  );
  assert.deepEqual(
    options.map(({ value, group, disabled }) => [value, group, disabled]),
    [
      ["base", "Anthropic / Claude", false],
      ["alternate", "Anthropic / Claude", false],
      ["high", "Anthropic / Claude", true],
      ["gemini", "Google / Gemini", true],
      ["absent", "不可用", true],
    ],
  );
  assert.match(options[0]!.label, /默认/);
  assert.equal(options[0]!.provider?.label, "测试网关");
  assert.equal(options[1]!.provider?.label, "备用网关");
  assert.match(options[2]!.label, /推理 high/);
  assert.equal(options[2]!.status, "已配置");
  assert.match(options[3]!.provider!.label, /已禁用/);
  const [anthropic] = groupModelOptions(options);
  assert.equal(anthropic?.count, 1);
  assert.deepEqual(
    new Map(
      anthropic?.providers.map(({ id, families }) => [
        id,
        families.map(({ name, variants }) => ({
          name,
          variants: variants.map(({ value, tier }) => [value, tier]),
        })),
      ]),
    ),
    new Map([
      [
        "relay",
        [
          {
            name: base.name,
            variants: [
              ["base", undefined],
              ["high", "推理 high"],
            ],
          },
        ],
      ],
      ["backup", [{ name: base.name, variants: [["alternate", undefined]] }]],
    ]),
  );

  const [manualTest] = modelOptions([gemini], [disabledProvider], gemini.id, {
    mode: "provider-test",
  });
  assert.equal(manualTest?.disabled, false);
  assert.match(manualTest!.provider!.label, /已禁用/);
  assert.equal(manualTest?.detail, "型号：gemini-test");
});
