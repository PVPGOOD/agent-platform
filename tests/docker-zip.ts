// Opt-in integration test. Uses a scripted model, real MCP tools and an isolated Docker volume.
// node --conditions=development --import tsx --test tests/docker-zip.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { ModelRouter, defaultModelConfiguration, type ModelProvider } from "@agent-platform/models";
import { createApplication } from "../backends/server/src/app.js";
import { SandboxMcpConfiguration } from "../backends/server/src/sandbox-mcp.js";
import { temporaryDirectory } from "./helpers.js";

// Deflated 资料/嵌套/结果.txt and README.md, different check codes under identical names.
const archives = [
  "UEsDBBQAAAgIALeJlF0BZRdxEwAAABEAAAAYAAAA6LWE5paZL+W1jOWlly/nu5PmnpwudHh0i/IM0HX2cHX21jXUNXe2dDMGAFBLAwQUAAAACAC3iZRdw3YL8QgAAAAGAAAACQAAAFJFQURNRS5tZCtOzC3ISQUAUEsBAhQAFAAACAgAt4mUXQFlF3ETAAAAEQAAABgAAAAAAAAAAAAAAIABAAAAAOi1hOaWmS/ltYzlpZcv57uT5p6cLnR4dFBLAQIUABQAAAAIALeJlF3DdgvxCAAAAAYAAAAJAAAAAAAAAAAAAACAAUkAAABSRUFETUUubWRQSwUGAAAAAAIAAgB9AAAAeAAAAAAA",
  "UEsDBBQAAAgIALeJlF2cf/9AEwAAABEAAAAYAAAA6LWE5paZL+W1jOWlly/nu5PmnpwudHh0i/IM0HX2cHX21jXSNXe2dDMGAFBLAwQUAAAACAC3iZRdw3YL8QgAAAAGAAAACQAAAFJFQURNRS5tZCtOzC3ISQUAUEsBAhQAFAAACAgAt4mUXZx//0ATAAAAEQAAABgAAAAAAAAAAAAAAIABAAAAAOi1hOaWmS/ltYzlpZcv57uT5p6cLnR4dFBLAQIUABQAAAAIALeJlF3DdgvxCAAAAAYAAAAJAAAAAAAAAAAAAACAAUkAAABSRUFETUUubWRQSwUGAAAAAAIAAgB9AAAAeAAAAAAA",
  "YnJva2Vu",
];
test("ZIP attachments: delegate to coding, extract same-name archives independently and report corruption", async () => {
  const dir = await temporaryDirectory("docker-zip");
  const ns = "agent-zip-test-" + crypto.randomUUID();
  const active = await createApplication({
    host: "127.0.0.1",
    port: 0,
    apiToken: "",
    connectorUrl: "ws://127.0.0.1:1/ws",
    connectorToken: "fixture",
    builtinMock: true,
    databasePath: join(dir, "fixture.sqlite"),
    keyPath: join(dir, "master.key"),
    sandboxDockerNamespace: ns,
  });
  const paths = new Set<string>();
  let redirected = false;
  const provider: ModelProvider = {
    id: "mock",
    simulated: true,
    health: async () => ({ ok: true }),
    async *stream(req) {
      const last = req.messages?.filter((m) => m.role === "tool").at(-1);
      const call = (name: string, args: Record<string, unknown>) => ({
        type: "tool_call" as const,
        call: { id: crypto.randomUUID(), name, args },
      });
      let text = "";
      if (req.purpose === "guard") text = '{"allow":true}';
      else if (req.purpose !== "synth") text = "{}";
      else if (last?.content.includes("本地附件")) {
        redirected = true;
        yield call("agent_delegate", { template: "coding", tasks: ["解压本轮附件并读取校验码"] });
      } else if (!last) {
        const path = (
          req.context?.includes('"commandExecution"')
            ? (JSON.parse(req.context).sandboxAttachments?.paths?.[0] as string)
            : req.input
        ).match(/uploads\/[0-9a-f-]+\/input-sample\.zip/)?.[0];
        if (!path || archives.some((a) => req.input.includes(a)))
          throw Error("Expected only a staged ZIP path");
        if (req.context?.includes('"commandExecution"')) {
          const target = path.replace("input-sample.zip", "extracted");
          yield call("tool_call", {
            tool: "sandbox.exec",
            args: {
              command:
                "unzip -q " + path + " -d " + target + " && cat " + target + "/资料/嵌套/结果.txt",
            },
          });
        } else {
          paths.add(path);
          if (paths.size === 1)
            yield call("agent_delegate", { template: "research", tasks: ["搜索同名仓库"] });
          else
            yield call("agent_delegate", {
              template: "coding",
              tasks: ["检查本轮上传的压缩包并解压读取校验码"],
            });
        }
      } else text = last.content.match(/ZIP-CHECK-\d-7C9F3/)?.[0] ?? "未读到校验码";
      if (text) yield { type: "text_delta", text };
      yield { type: "end", reason: text ? "stop" : "tool_use" };
    },
  };
  try {
    active.configuration.router = () =>
      new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration);
    active.store.users.setAccountRole("mock", "tester", "owner");
    new SandboxMcpConfiguration(active.store).patchBuiltin({
      revision: 1,
      enabled: true,
      values: { useDocker: true },
    });
    active.platform.setMemoryOrganizationEnabled(false);
    await active.app.ready();
    for (const [index, dataBase64] of archives.entries()) {
      let reply = await active.app.inject({
        method: "POST",
        url: "/api/v1/simulator/messages",
        payload: {
          connectorId: "mock-builtin",
          userId: "tester",
          nickname: "测试",
          conversationId: "zip-" + index,
          text: index === 0 ? "这个呢" : "请解压并检查附件",
          mentionBot: index !== 0,
          uploads: [{ fileName: "sample.zip", dataBase64 }],
        },
      });
      assert.equal(reply.statusCode, 201, reply.body);
      await active.platform.idle();
      if (index === 0) {
        assert.equal(active.store.archive.messages().filter((m) => m.self).length, 0);
        reply = await active.app.inject({
          method: "POST",
          url: "/api/v1/simulator/messages",
          payload: {
            connectorId: "mock-builtin",
            userId: "tester",
            nickname: "测试",
            conversationId: "zip-0",
            text: "这个呢",
            mentionBot: true,
          },
        });
        assert.equal(reply.statusCode, 201);
        await active.platform.idle();
      }
      const message = active.store.archive
        .messages()
        .find((m) => m.message.messageId === reply.json().messageId)!;
      const run = active.store.runs.forMessage(message.id)!;
      const nodes = active.store.executions.list(run.id);
      const exec = nodes.find((n) => n.name === "sandbox_exec");
      assert.ok(exec, JSON.stringify(nodes.map((n) => [n.name, n.state, n.error])));
      assert.equal(
        (exec.output as { exitCode: number }).exitCode === 0,
        index < 2,
        JSON.stringify(exec.output),
      );
      assert.equal(run.output, index < 2 ? "ZIP-CHECK-" + (index + 1) + "-7C9F3" : "未读到校验码");
    }
    assert.ok(redirected);
    assert.equal(paths.size, 3);
  } finally {
    await active.app.close();
    const docker = promisify(execFile);
    await docker("docker", ["rm", "-f", ns], { windowsHide: true }).catch(() => {});
    await docker("docker", ["volume", "rm", ns], { windowsHide: true }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
