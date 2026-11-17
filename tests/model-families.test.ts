import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProviderModel } from "@agent-platform/api-contracts";
import { modelFamilies, modelTiers } from "../frontends/console/src/lib/model-families.js";

test("groups catalog-backed variants under the base and preserves individual remote IDs", () => {
  const catalogId = "anthropic/claude-sonnet-5-5";
  const base: ProviderModel = {
    name: "Claude Sonnet 5.5",
    remoteModelId: "claude-sonnet-5-5",
    contextWindow: 32768,
    metadata: { catalogId },
  };
  const high: ProviderModel = {
    ...base,
    remoteModelId: "claude-sonnet-5-5-high",
    metadata: { catalogId, match: "base-model", effort: "high" },
  };
  const legacy: ProviderModel = {
    ...base,
    name: "claude-sonnet-5-5-low",
    remoteModelId: "claude-sonnet-5-5-low",
    metadata: { catalogId, match: "base-model" },
  };
  const unknown: ProviderModel = {
    name: base.name,
    remoteModelId: "claude-sonnet-5-5-preview",
    contextWindow: 32768,
  };
  const families = modelFamilies([high, unknown, legacy, base]);
  const sonnet = families.find((family) => family.variants.length === 3);
  assert.equal(families.length, 2);
  assert.equal(sonnet?.reference, base);
  assert.deepEqual(
    sonnet?.variants.map((variant) => variant.remoteModelId),
    [base.remoteModelId, legacy.remoteModelId, high.remoteModelId],
  );
  assert.equal(modelTiers(legacy).effort, "low");
  assert.equal(modelFamilies([high, legacy])[0]?.variants.length, 2);
});
