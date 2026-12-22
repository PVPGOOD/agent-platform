import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blendedPrice,
  suggestedTags,
  visibleEndpoints,
  type Endpoint,
} from "../frontends/console/src/lib/openrouter-endpoints.js";
const base: Endpoint = {
  name: "Inworld",
  tag: "inworld/us",
  implicit: true,
  tools: true,
  precision: null,
  tier: null,
  uptime: null,
  latencyMs: null,
  throughput: null,
  outputPerMillion: 0.36,
  readPerMillion: 0.003,
  inputPerMillion: 0.06,
};
const fp8 = { ...base, name: "CoreWeave", tag: "coreweave/fp8", precision: "FP8", throughput: 230 };
test("OpenRouter recommendations require the exact model, tools and cache", () => {
  const rows = [fp8, base];
  assert.deepEqual(suggestedTags("qwen/qwen4-35b-a3b", rows), [base.tag]);
  assert.deepEqual(suggestedTags("deepseek/deepseek-v4.1-flash", rows), [fp8.tag]);
  assert.deepEqual(suggestedTags("qwen/qwen4-35b-a3b:tee", rows), []);
  assert.deepEqual(
    suggestedTags("qwen/qwen4-35b-a3b", [
      { ...base, tools: false },
      { ...base, implicit: false },
    ]),
    [],
  );
});
test("OpenRouter filters combine with sorting and missing metrics stay last", () => {
  const rows = [base, fp8];
  assert.equal(blendedPrice(base)?.toFixed(4), "0.0087");
  assert.equal(blendedPrice({ ...base, readPerMillion: null }), null);
  assert.deepEqual(
    visibleEndpoints(rows, [], { feature: "", precision: "", sort: "throughput", query: "" }),
    [fp8, base],
  );
  assert.deepEqual(
    visibleEndpoints(rows, [fp8.tag], {
      feature: "selected",
      precision: "FP8",
      sort: "default",
      query: "CORE",
    }),
    [fp8],
  );
  assert.deepEqual(
    visibleEndpoints(rows, [base.tag], {
      feature: "selected",
      precision: "FP8",
      sort: "default",
      query: "",
    }),
    [],
  );
});
