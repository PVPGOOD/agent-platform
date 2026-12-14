import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  callSandboxMcp,
  DockerSandboxClient,
  sandboxExecInput,
  type DockerRunner,
  type SandboxOptions,
} from "@agent-platform/tools";
import { PlatformStore } from "@agent-platform/store";
import { BuiltinMcpRegistry } from "../backends/server/src/builtin-mcp.js";
import { SandboxMcpConfiguration } from "../backends/server/src/sandbox-mcp.js";

test("DockerSandboxClient enforces 1c1g isolation flags, rejects path traversal, and runs commands in /workspace", async () => {
  assert.throws(() => sandboxExecInput.parse({ command: "ls", cwd: "../etc" }));
  assert.throws(() => sandboxExecInput.parse({ command: "ls", cwd: "/etc" }));

  const calls: string[][] = [];
  let created = false;
  const fakeRunner: DockerRunner = async (args) => {
    calls.push(args);
    if (args[0] === "inspect") {
      return created
        ? { exitCode: 0, stdout: "true\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "No such object" };
    }
    if (args[0] === "run") {
      created = true;
      return { exitCode: 0, stdout: "container-id\n", stderr: "" };
    }
    if (args[0] === "exec") {
      return { exitCode: 0, stdout: "moshiro\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "29.2.1\n", stderr: "" };
  };

  const client = new DockerSandboxClient(fakeRunner);
  const options: SandboxOptions = {
    image: "agent-platform-sandbox:alpine",
    containerName: "agent-platform-sandbox",
    volumeName: "agent-platform-sandbox-workspace",
    cpus: "1",
    memoryMb: 1024,
    proxyUrl: "http://host.docker.internal:7897",
    timeoutSeconds: 30,
  };

  const result = (await callSandboxMcp(client, options, "sandbox_exec", {
    command: "ls",
    cwd: "moshiro",
  })) as { exitCode: number; workdir: string; stdout: string };

  assert.equal(result.exitCode, 0);
  assert.equal(result.workdir, "/workspace/moshiro");
  assert.equal(result.stdout.trim(), "moshiro");

  const runCall = calls.find((c) => c[0] === "run")!;
  assert.ok(runCall.includes("--cpus=1"));
  assert.ok(runCall.includes("--memory=1024m"));
  assert.ok(runCall.includes("--cap-drop=ALL"));
  assert.ok(runCall.includes("--user=1000:1000"));
  assert.ok(runCall.includes("HTTPS_PROXY=http://host.docker.internal:7897"));
});

test("SandboxMcpConfiguration auto-registers in BuiltinMcpRegistry and exposes sandbox tools", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-platform-sandbox-"));
  const store = new PlatformStore(path.join(dir, "platform.sqlite"));
  const fakeRunner: DockerRunner = async (args) => {
    if (args[0] === "version") return { exitCode: 0, stdout: "29.2.1", stderr: "" };
    if (args[0] === "image") return { exitCode: 0, stdout: "[]", stderr: "" };
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  const registry = new BuiltinMcpRegistry().register(
    new SandboxMcpConfiguration(store, new DockerSandboxClient(fakeRunner)),
  );

  try {
    const initial = registry.list().find((item) => item.id === "sandbox")!;
    assert.equal(initial.enabled, false);
    assert.equal(initial.tools.length, 2);
    assert.equal(registry.tools().length, 0);

    const enabled = registry.patch("sandbox", {
      revision: initial.revision,
      enabled: true,
      values: { memoryMb: 1024, proxyUrl: "http://host.docker.internal:7897" },
    });
    assert.equal(enabled.enabled, true);
    assert.equal(registry.tools().length, 2);

    const checked = await registry.check("sandbox");
    assert.equal(checked.status, "ok");
    assert.ok(checked.statusSummary?.includes("agent-platform-sandbox:alpine"));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
