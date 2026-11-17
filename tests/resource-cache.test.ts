import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearResourceCache,
  readResourceCache,
  writeResourceCache,
} from "../frontends/console/src/lib/resource-cache.js";

test("navigation cache keeps the latest result separate for each API client and resource", () => {
  const client = {};
  const newClient = {};
  writeResourceCache(client, "providers", ["old"]);
  writeResourceCache(client, "providers", ["new"]);
  writeResourceCache(client, "agents", []);
  writeResourceCache(newClient, "providers", ["other"]);
  assert.deepEqual(readResourceCache(client, "providers"), ["new"]);
  assert.deepEqual(readResourceCache(client, "agents"), []);
  clearResourceCache(client);
  assert.equal(readResourceCache(client, "providers"), undefined);
  assert.deepEqual(readResourceCache(newClient, "providers"), ["other"]);
});

test("navigation cache bounds the number of retained results", () => {
  const client = {};
  for (let index = 0; index < 32; index++) writeResourceCache(client, `run:${index}`, index);
  writeResourceCache(client, "run:0", 0);
  writeResourceCache(client, "run:32", 32);
  assert.equal(readResourceCache(client, "run:1"), undefined);
  assert.equal(readResourceCache(client, "run:0"), 0);
  assert.equal(readResourceCache(client, "run:32"), 32);
});
