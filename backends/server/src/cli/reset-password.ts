import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { resolve } from "node:path";
import { PlatformStore } from "@agent-platform/store";
import { createBetterAuth } from "../better-auth.js";
import { projectRoot } from "../config.js";

function readArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

async function promptPassword(label: string): Promise<string> {
  if (!stdin.isTTY) {
    throw new Error("非交互终端请通过 --password <新密码> 传入新密码。");
  }
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(label)).trim();
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const dbPath = resolve(projectRoot, process.env.DATABASE_PATH ?? ".data/platform.sqlite");
  const store = new PlatformStore(dbPath);
  try {
    const owner = store.auth.owner();
    if (!owner) {
      throw new Error("尚未初始化管理员账号，无需重置密码，请直接打开控制台完成首次初始化。");
    }

    const argPassword = readArgValue("--password");
    const newPassword = (argPassword ?? (await promptPassword(`请输入 ${owner.email} 的新密码（至少 8 位）: `))).trim();
    if (newPassword.length < 8 || newPassword.length > 128) {
      throw new Error("密码长度需在 8 到 128 位字符之间。");
    }

    const auth = createBetterAuth(store, {
      ...(process.env.BETTER_AUTH_SECRET?.trim()
        ? { secret: process.env.BETTER_AUTH_SECRET.trim() }
        : {}),
    });
    const ctx = await auth.$context;
    const account = await ctx.internalAdapter.findCredentialAccount(owner.id);
    const passwordHash = await ctx.password.hash(newPassword);

    if (account) {
      await ctx.internalAdapter.updateAccount(account.id, { password: passwordHash });
    } else {
      await ctx.internalAdapter.linkAccount({
        userId: owner.id,
        providerId: "credential",
        accountId: owner.id,
        password: passwordHash,
      });
    }
    await ctx.internalAdapter.deleteUserSessions(owner.id);
    store.audit.recordSecurityEvent({
      eventType: "password.changed",
      severity: "warning",
      ip: "127.0.0.1",
      actor: owner.email,
      userAgent: "cli/reset-password",
      detail: `已通过服务器 CLI 重置管理员 ${owner.email} 的密码，并注销全部现有会话`,
    });

    console.log(`已重置管理员 ${owner.email} 的密码，并已使所有现有登录会话失效。`);
  } finally {
    store.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
