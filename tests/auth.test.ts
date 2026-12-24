import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApplication } from "../backends/server/src/app.js";

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `agent-platform-${prefix}-`));
}

function extractCookie(setCookieHeader: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  assert.ok(list.length > 0, "Expected Set-Cookie header");
  const sessionCookie = list.find((c) => c.includes("session_token")) ?? list[0]!;
  assert.match(sessionCookie, /HttpOnly/i);
  return sessionCookie.split(";")[0]!;
}

test("all protected API routes require authentication even when API_TOKEN is empty", async () => {
  const dir = await makeTempDir("auth-strict");
  const { app } = await createApplication({
    host: "127.0.0.1",
    port: 3100,
    databasePath: ":memory:",
    keyPath: join(dir, "master.key"),
    connectorUrl: "ws://127.0.0.1:1",
    connectorToken: "",
    apiToken: "",
  });
  try {
    const headers = { host: "127.0.0.1:3100" };
    const health = await app.inject({ method: "GET", url: "/api/v1/health", headers });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { ok: true });

    const session = await app.inject({ method: "GET", url: "/api/v1/auth/session", headers });
    assert.equal(session.statusCode, 200);
    assert.deepEqual(session.json(), {
      authenticated: false,
      authMethod: null,
      user: null,
      setupRequired: true,
    });

    for (const url of [
      "/api/v1/providers",
      "/API/v1/providers",
      "/api/v1/conversations",
      "/api/v1/runs",
      "/api/v1/mcp",
      "/api/v1/openapi.json",
      "/api/v1/audit/stats",
      "/api/v1/webhooks",
      "/api/v1/media/mock/0123456789abcdef",
    ]) {
      const res = await app.inject({ method: "GET", url, headers });
      assert.equal(res.statusCode, 401, `Expected 401 for ${url}, got ${res.statusCode}`);
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(res.headers["x-frame-options"], "DENY");
    }

    // Malformed Origin header must return 403, never 500
    const badOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { ...headers, origin: "not-a-valid-url" },
    });
    assert.equal(badOrigin.statusCode, 403);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Better Auth setup, lock-out, login, brute-force webhook alerts, audit stats, and logout", async () => {
  const dir = await makeTempDir("auth-better");
  const webhookCalls: Array<{ url: string; body: string; signature: string | null }> = [];
  const { app } = await createApplication(
    {
      host: "127.0.0.1",
      port: 3100,
      databasePath: ":memory:",
      keyPath: join(dir, "master.key"),
      connectorUrl: "ws://127.0.0.1:1",
      connectorToken: "",
      apiToken: "",
    },
    undefined,
    {
      webhookFetch: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers);
        webhookCalls.push({
          url,
          body: String(init?.body ?? ""),
          signature: headers.get("x-agent-platform-signature"),
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    },
  );
  try {
    const headers = { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100" };

    // 1. First-time owner setup
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      headers,
      payload: {
        name: "Owner",
        email: "owner@example.com",
        password: "StrongPassword123!",
      },
    });
    assert.equal(setup.statusCode, 200, setup.body);
    assert.equal(setup.json().authenticated, true);
    assert.equal(setup.json().user.email, "owner@example.com");
    const cookie = extractCookie(setup.headers["set-cookie"]);

    // 2. Second setup attempt is locked out
    const secondSetup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      headers,
      payload: {
        name: "Mallory",
        email: "mallory@example.com",
        password: "StrongPassword123!",
      },
    });
    assert.equal(secondSetup.statusCode, 403);

    // 3a. Reject SSRF webhook URL pointing to loopback / metadata IP
    const ssrfRes = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks",
      headers: { ...headers, cookie },
      payload: {
        name: "SSRF Test",
        url: "http://169.254.169.254/latest/meta-data/",
        format: "generic",
        enabled: true,
        events: ["login.failure"],
      },
    });
    assert.equal(ssrfRes.statusCode, 400);

    // 3b. Configure a ShiroBot.Plugin.Webhook endpoint on loopback (must be allowed, metadata still blocked)
    const shiroCalls: Array<{ auth: string | null; token: string | null; body: string }> = [];
    const shiroCreate = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks",
      headers: { ...headers, cookie },
      payload: {
        name: "ShiroBot Local",
        url: "http://127.0.0.1:7001/plugin/Webhook/push",
        format: "shirobot",
        secret: "shiro-token-xyz",
        enabled: true,
        events: ["login.success"],
      },
    });
    assert.equal(shiroCreate.statusCode, 200, shiroCreate.body);
    assert.equal(shiroCreate.json().format, "shirobot");
    void shiroCalls;

    const shiroMetadata = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks",
      headers: { ...headers, cookie },
      payload: {
        name: "ShiroBot Metadata Blocked",
        url: "http://169.254.169.254/plugin/Webhook/push",
        format: "shirobot",
        enabled: true,
        events: ["login.success"],
      },
    });
    assert.equal(shiroMetadata.statusCode, 400);

    // 3c. Configure a generic webhook with brute-force threshold = 3
    const webhookRes = await app.inject({
      method: "POST",
      url: "/api/v1/webhooks",
      headers: { ...headers, cookie },
      payload: {
        name: "Security Alert",
        url: "https://hooks.example.com/security",
        format: "generic",
        secret: "webhook-signing-secret",
        enabled: true,
        events: ["login.success", "login.failure", "brute_force.detected"],
        bruteForceThreshold: 3,
        bruteForceWindowSec: 300,
      },
    });
    assert.equal(webhookRes.statusCode, 200, webhookRes.body);
    const webhookId = webhookRes.json().id as string;

    // 4. Test webhook endpoint directly
    const testRes = await app.inject({
      method: "POST",
      url: `/api/v1/webhooks/${webhookId}/test`,
      headers: { ...headers, cookie },
      payload: {},
    });
    assert.equal(testRes.statusCode, 200, testRes.body);
    assert.equal(testRes.json().status, "sent");
    assert.ok(webhookCalls.at(-1)?.signature?.startsWith("sha256="));

    // 5. Logout revokes session
    const logout = await app.inject({
      method: "POST",
      url: "/api/v1/auth/logout",
      headers: { ...headers, cookie },
    });
    assert.equal(logout.statusCode, 200);
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/v1/providers", headers: { ...headers, cookie } }))
        .statusCode,
      401,
    );

    // 6. Trigger 3 failed logins -> brute_force.detected webhook fires
    for (let i = 0; i < 3; i++) {
      const bad = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        headers,
        payload: { email: "owner@example.com", password: "WrongPassword!" },
      });
      assert.equal(bad.statusCode, 401);
    }

    // 7. Valid login succeeds
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers,
      payload: { email: "owner@example.com", password: "StrongPassword123!" },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie2 = extractCookie(login.headers["set-cookie"]);

    // 8. Check audit stats & security events
    const stats = await app.inject({
      method: "GET",
      url: "/api/v1/audit/stats?range=24h",
      headers: { ...headers, cookie: cookie2 },
    });
    assert.equal(stats.statusCode, 200, stats.body);
    assert.ok(stats.json().totalRequests >= 7);
    assert.equal(stats.json().loginFailureCount, 3);
    assert.equal(stats.json().bruteForceCount, 1);
    assert.equal(stats.json().loginSuccessCount, 1);

    const events = await app.inject({
      method: "GET",
      url: "/api/v1/audit/security-events",
      headers: { ...headers, cookie: cookie2 },
    });
    assert.equal(events.statusCode, 200);
    assert.ok(events.json().some((e: { eventType: string }) => e.eventType === "brute_force.detected"));

    const reqLogs = await app.inject({
      method: "GET",
      url: "/api/v1/audit/requests?limit=20",
      headers: { ...headers, cookie: cookie2 },
    });
    assert.equal(reqLogs.statusCode, 200);
    assert.ok(reqLogs.json().length > 0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.ok(
    webhookCalls.some((c) => c.body.includes("brute_force.detected")),
    "Expected brute_force.detected webhook call",
  );
  assert.ok(
    webhookCalls.some((c) => c.body.includes("login.success")),
    "Expected login.success webhook call",
  );
});

test("PUBLIC_ORIGINS allows configured Tunnel host/origin and resolves forwarded IP", async () => {
  const dir = await makeTempDir("auth-public-origins");
  const { app } = await createApplication({
    host: "127.0.0.1",
    port: 3100,
    databasePath: ":memory:",
    keyPath: join(dir, "master.key"),
    connectorUrl: "ws://127.0.0.1:1",
    connectorToken: "",
    apiToken: "",
    publicOrigins: ["https://agent.example.com"],
  });
  try {
    const allowed = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: {
        host: "agent.example.com",
        origin: "https://agent.example.com",
        "cf-connecting-ip": "203.0.113.42",
      },
    });
    assert.equal(allowed.statusCode, 200);

    const unknownHost = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "evil.example.net" },
    });
    assert.equal(unknownHost.statusCode, 403);

    const unknownOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/health",
      headers: { host: "agent.example.com", origin: "https://evil.example.net" },
    });
    assert.equal(unknownOrigin.statusCode, 403);

    // Ensure the audit log captured the forwarded client IP.
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      headers: {
        host: "agent.example.com",
        origin: "https://agent.example.com",
        "cf-connecting-ip": "203.0.113.42",
      },
      payload: {
        name: "Owner",
        email: "owner@example.com",
        password: "StrongPassword123!",
      },
    });
    assert.equal(setup.statusCode, 200, setup.body);
    const cookie = extractCookie(setup.headers["set-cookie"]);
    const stats = await app.inject({
      method: "GET",
      url: "/api/v1/audit/stats?range=1h",
      headers: { host: "agent.example.com", cookie },
    });
    assert.equal(stats.statusCode, 200);
    assert.ok(stats.json().topIps.some((r: { ip: string }) => r.ip === "203.0.113.42"));
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("rememberMe controls persistent vs session cookie and changePassword revokes other sessions", async () => {
  const dir = await makeTempDir("auth-remember-password");
  const { app } = await createApplication({
    host: "127.0.0.1",
    port: 3100,
    databasePath: ":memory:",
    keyPath: join(dir, "master.key"),
    connectorUrl: "ws://127.0.0.1:1",
    connectorToken: "",
    apiToken: "",
  });
  try {
    const headers = { host: "127.0.0.1:3100", origin: "http://127.0.0.1:3100" };
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      headers,
      payload: {
        name: "Owner",
        email: "owner@example.com",
        password: "OldPassword123!",
      },
    });
    assert.equal(setup.statusCode, 200, setup.body);

    // 1. rememberMe: true -> session cookie has Max-Age
    const loginRemember = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers,
      payload: {
        email: "owner@example.com",
        password: "OldPassword123!",
        rememberMe: true,
      },
    });
    assert.equal(loginRemember.statusCode, 200, loginRemember.body);
    const rememberSetCookies = Array.isArray(loginRemember.headers["set-cookie"])
      ? loginRemember.headers["set-cookie"]
      : [String(loginRemember.headers["set-cookie"] ?? "")];
    const rememberSessionHeader = rememberSetCookies.find((c) => c.includes("session_token")) ?? "";
    assert.match(rememberSessionHeader, /Max-Age=/i);
    const rememberedCookie = extractCookie(loginRemember.headers["set-cookie"]);

    // 2. rememberMe: false -> session-only cookie (no Max-Age) + dont_remember cookie
    const loginEphemeral = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers,
      payload: {
        email: "owner@example.com",
        password: "OldPassword123!",
        rememberMe: false,
      },
    });
    assert.equal(loginEphemeral.statusCode, 200, loginEphemeral.body);
    const ephemeralSetCookies = Array.isArray(loginEphemeral.headers["set-cookie"])
      ? loginEphemeral.headers["set-cookie"]
      : [String(loginEphemeral.headers["set-cookie"] ?? "")];
    const ephemeralSessionHeader = ephemeralSetCookies.find((c) => c.includes("session_token")) ?? "";
    assert.doesNotMatch(ephemeralSessionHeader, /Max-Age=/i);
    assert.ok(ephemeralSetCookies.some((c) => c.includes("dont_remember")));
    const ephemeralCookie = extractCookie(loginEphemeral.headers["set-cookie"]);

    // 3. Unauthenticated password change rejected
    const unauthChange = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password",
      headers,
      payload: {
        currentPassword: "OldPassword123!",
        newPassword: "NewPassword456!",
      },
    });
    assert.equal(unauthChange.statusCode, 401);

    // 4. Wrong currentPassword rejected
    const wrongCurrent = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password",
      headers: { ...headers, cookie: rememberedCookie },
      payload: {
        currentPassword: "WrongPassword!",
        newPassword: "NewPassword456!",
      },
    });
    assert.equal(wrongCurrent.statusCode, 400);
    assert.equal(wrongCurrent.json().error.code, "INVALID_CURRENT_PASSWORD");

    // 5. Valid password change revokes other session and rotates current cookie
    const changed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/password",
      headers: { ...headers, cookie: rememberedCookie },
      payload: {
        currentPassword: "OldPassword123!",
        newPassword: "NewPassword456!",
        revokeOtherSessions: true,
      },
    });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(changed.json(), { ok: true });
    const rotatedCookie = extractCookie(changed.headers["set-cookie"]);

    // Other session must be revoked
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/providers",
          headers: { ...headers, cookie: ephemeralCookie },
        })
      ).statusCode,
      401,
    );

    // Current rotated session still works
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/providers",
          headers: { ...headers, cookie: rotatedCookie },
        })
      ).statusCode,
      200,
    );

    // Audit recorded password.changed event
    const events = await app.inject({
      method: "GET",
      url: "/api/v1/audit/security-events",
      headers: { ...headers, cookie: rotatedCookie },
    });
    assert.equal(events.statusCode, 200);
    assert.ok(events.json().some((e: { eventType: string }) => e.eventType === "password.changed"));

    // Old password fails, new password succeeds
    const oldLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers,
      payload: { email: "owner@example.com", password: "OldPassword123!" },
    });
    assert.equal(oldLogin.statusCode, 401);

    const newLogin = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers,
      payload: { email: "owner@example.com", password: "NewPassword456!" },
    });
    assert.equal(newLogin.statusCode, 200, newLogin.body);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Bearer API_TOKEN still authenticates programmatic callers", async () => {
  const dir = await makeTempDir("auth-bearer");
  const apiToken = "test-programmatic-api-token-1234";
  const { app } = await createApplication({
    host: "127.0.0.1",
    port: 3100,
    databasePath: ":memory:",
    keyPath: join(dir, "master.key"),
    connectorUrl: "ws://127.0.0.1:1",
    connectorToken: "",
    apiToken,
  });
  try {
    const headers = { host: "127.0.0.1:3100" };
    assert.equal(
      (await app.inject({ method: "GET", url: "/api/v1/providers", headers })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/providers",
          headers: { ...headers, authorization: `Bearer ${apiToken}` },
        })
      ).statusCode,
      200,
    );
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
