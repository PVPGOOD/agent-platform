import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatDuration,
  formatPercent,
  formatTokens,
} from "../frontends/console/src/lib/format.js";

test("console durations switch to seconds at 1000 ms and round to one decimal", () => {
  assert.equal(formatDuration(undefined), "未记录");
  assert.equal(formatDuration(0), "0 ms");
  assert.equal(formatDuration(999), "999 ms");
  assert.equal(formatDuration(1000), "1 s");
  assert.equal(formatDuration(1100), "1.1 s");
  assert.equal(formatDuration(4656), "4.7 s");
});

test("console compacts token counts and shows cache hit percentages", () => {
  assert.equal(formatTokens(862), "862");
  assert.equal(formatTokens(4656), "4.7k");
  assert.equal(formatTokens(1_048_576), "1m");
  assert.equal(formatTokens(1_250_000_000), "1.3b");
  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.12345), "12.3%");
});
