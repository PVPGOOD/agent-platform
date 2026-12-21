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
import { DockerSandboxClient } from "@agent-platform/tools";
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
        yield call("agent_delegate", {
          template: "coding",
          plan: "inventory",
          tasks: ["解压本轮附件并读取校验码"],
        });
      } else if (last?.content.includes("LIST-ONLY")) {
        yield call("agent_resume", {
          sessionId: JSON.parse(last.content).sessionId,
          plan: "inventory",
          task: "现在可以解压没？请解压并读取校验码",
        });
      } else if (!last) {
        const path = (
          req.context?.includes('"commandExecution"')
            ? (JSON.parse(req.context).sandboxAttachments?.paths?.[0] as string)
            : req.input
        ).match(/uploads\/[0-9a-f-]+\/input-sample\.zip/)?.[0];
        if (!path || archives.some((a) => req.input.includes(a)))
          throw Error("Expected only a staged ZIP path");
        if (req.context?.includes('"commandExecution"')) {
          if (req.input.includes("仅列根目录")) {
            assert.doesNotMatch(req.context, /archiveExtraction/);
            text = "LIST-ONLY";
          } else {
            assert.match(req.context, /archiveExtraction/);
            yield call("tool_call", { tool: "sandbox.extract_archive", args: { path } });
          }
        } else {
          paths.add(path);
          if (paths.size === 1)
            yield call("agent_delegate", { template: "research", tasks: ["搜索同名仓库"] });
          else if (paths.size === 2)
            yield call("agent_delegate", {
              template: "coding",
              plan: "inventory",
              tasks: ["仅列根目录"],
            });
          else
            yield call("agent_delegate", {
              template: "coding",
              plan: "archive",
              tasks: ["检查本轮上传的压缩包并解压读取校验码"],
            });
        }
      } else if (last.content.includes("extracted-") && last.content.includes("directory")) {
        const dir = last.content.match(/extracted-[A-Za-z0-9]+/)![0];
        yield call("tool_call", {
          tool: "sandbox.read_file",
          args: { path: dir + "/资料/嵌套/结果.txt" },
        });
      } else text = last.content.match(/ZIP-CHECK-\d-7C9F3/)?.[0] ?? "未读到校验码";
      if (text) yield { type: "text_delta", text };
      yield { type: "end", reason: text ? "stop" : "tool_use" };
    },
  };
  try {
    active.configuration.router = () =>
      new ModelRouter(new Map([["mock", provider]]), defaultModelConfiguration);
    let review = true;
    active.configuration.guardEnabled = () => review;
    active.store.users.setAccountRole("mock", "tester", "member");
    new SandboxMcpConfiguration(active.store).patchBuiltin({
      revision: 1,
      enabled: true,
      values: { useDocker: true },
    });
    active.platform.setMemoryOrganizationEnabled(false);
    await active.app.ready();
    for (const [index, dataBase64] of [...archives, archives[0]!, archives[1]!].entries()) {
      review = index < 3;
      if (index === 4) active.store.users.setAccountRole("mock", "tester", "owner");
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
      if (index === 1) assert.ok(nodes.some((n) => n.name === "agent_resume"));
      const exec = nodes.find((n) => n.name === "sandbox_extract_archive");
      assert.ok(exec, JSON.stringify(nodes.map((n) => [n.name, n.state, n.error])));
      assert.ok(!nodes.some((n) => ["sandbox_exec", "sandbox_host_exec"].includes(n.name)));
      if (index === 3) assert.match(exec.error ?? "", /模型审核关闭/);
      const ok = index < 2 || index === 4;
      assert.equal(
        Boolean((exec.output as { directory?: string } | undefined)?.directory),
        ok,
        JSON.stringify([exec.state, exec.error, exec.output]),
      );
      if (index !== 3)
        assert.equal(
          run.output,
          ok ? "ZIP-CHECK-" + (index === 4 ? 2 : index + 1) + "-7C9F3" : "未读到校验码",
        );
    }
    assert.ok(redirected);
    assert.equal(paths.size, 5);
  } finally {
    await active.app.close();
    const docker = promisify(execFile);
    await docker("docker", ["rm", "-f", ns], { windowsHide: true }).catch(() => {});
    await docker("docker", ["volume", "rm", ns], { windowsHide: true }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test("isolated extraction supports tar codecs and 7z, rejects links and traversal", async () => {
  const name = "agent-archive-test-" + crypto.randomUUID();
  const client = new DockerSandboxClient();
  const options = {
    mode: "docker" as const,
    image: "agent-platform-sandbox:alpine",
    containerName: name,
    volumeName: name,
    cpus: "1",
    memoryMb: 1024,
    timeoutSeconds: 30,
  };
  const docker = (...args: string[]) =>
    promisify(execFile)("docker", args, { windowsHide: true, timeout: 20000 });
  const exec = (...args: string[]) => docker("exec", name, ...args);
  try {
    await client.ensureRunning(options);
    await exec(
      "python3",
      "-c",
      `import tarfile, pathlib, zipfile
p=pathlib.Path("结果.txt")
p.write_text("check")
for suffix in ["", "gz","bz2","xz"]:
    with tarfile.open("a.tar"+("."+suffix if suffix else ""),"w:"+suffix) as f: f.add(p)
with zipfile.ZipFile("bad.zip","w") as f: f.writestr("../outside.txt","bad")
pathlib.Path("shortcut").symlink_to(p)
with tarfile.open("link.tar","w") as f: f.add("shortcut")`,
    );
    await exec("7z", "a", "a.7z", "结果.txt");
    for (const ext of ["tar", "tar.gz", "tar.bz2", "tar.xz", "7z"]) {
      const result = await client.extractArchive({ path: "a." + ext }, options);
      assert.deepEqual(result.entries, ["结果.txt"]);
      assert.equal((await exec("cat", result.directory + "/结果.txt")).stdout, "check");
    }
    await assert.rejects(client.extractArchive({ path: "link.tar" }, options), /链接/);
    await assert.rejects(client.extractArchive({ path: "bad.zip" }, options), /路径/);
    await assert.rejects(client.extractArchive({ path: "../bad.zip" }, options));
    await exec("test", "!", "-e", "outside.txt");
  } finally {
    await docker("rm", "-f", name).catch(() => {});
    await docker("volume", "rm", name).catch(() => {});
  }
});
