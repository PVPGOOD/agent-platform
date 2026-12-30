import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type {
  AuthChangePasswordInput,
  AuthLoginInput,
  AuthMethod,
  AuthSessionView,
  AuthSetupInput,
  AuthUser,
} from "@agent-platform/api-contracts";
import type { PlatformStore } from "@agent-platform/store";
import { createBetterAuth, type BetterAuthInstance } from "./better-auth.js";
import type { ServerConfig } from "./config.js";
import { HttpError } from "./errors.js";
import type { SecurityWebhookService } from "./webhooks.js";

export interface AuthPrincipal {
  method: AuthMethod;
  user: AuthUser | null;
}

declare module "fastify" {
  interface FastifyRequest {
    authPrincipal?: AuthPrincipal | null;
    requestStartMs?: number;
  }
}

export function isPublicApiRoute(method: string, pathname: string): boolean {
  if (method === "GET" && pathname === "/api/v1/health") return true;
  if (method === "GET" && pathname === "/api/v1/auth/session") return true;
  if (method === "POST" && pathname === "/api/v1/auth/setup") return true;
  if (method === "POST" && pathname === "/api/v1/auth/login") return true;
  if (method === "POST" && pathname === "/api/v1/auth/logout") return true;
  return false;
}

function toWebHeaders(request: FastifyRequest): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    }
  }
  return headers;
}

function applySetCookies(source: Headers, reply: FastifyReply): void {
  const getSetCookie = (source as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const cookies =
    typeof getSetCookie === "function"
      ? getSetCookie.call(source)
      : source.get("set-cookie")
        ? [source.get("set-cookie")!]
        : [];
  if (cookies.length > 0) {
    reply.header("Set-Cookie", cookies.length === 1 ? cookies[0]! : cookies);
  }
}

function mapUser(raw: {
  id: string;
  name: string;
  email: string;
  image?: string | null | undefined;
}): AuthUser {
  return {
    id: raw.id,
    name: raw.name,
    email: raw.email,
    image: raw.image ?? null,
    role: "owner",
  };
}

export function resolveClientIp(request: FastifyRequest, trustProxyHeaders: boolean): string {
  if (trustProxyHeaders) {
    const cf = request.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim().slice(0, 128);
    const xff = request.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      const first = xff.split(",")[0]?.trim();
      if (first) return first.slice(0, 128);
    }
  }
  return request.ip;
}

export class AuthService {
  private readonly apiToken: string;
  private readonly envOrigins: string[];
  private readonly localHostnames: Set<string>;
  private readonly localPort: string;
  readonly betterAuth: BetterAuthInstance;

  constructor(
    private readonly store: PlatformStore,
    config: Pick<
      ServerConfig,
      "host" | "port" | "apiToken" | "betterAuthSecret" | "publicOrigins" | "sessionTtlDays"
    >,
    private readonly webhooks: SecurityWebhookService,
  ) {
    this.apiToken = config.apiToken ?? "";
    const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
    this.localHostnames = new Set(["127.0.0.1", "localhost", "[::1]", config.host]);
    this.localPort = String(config.port);
    this.envOrigins = (config.publicOrigins ?? [])
      .map((item) => item.trim())
      .filter(Boolean)
      .flatMap((raw) => {
        try {
          const parsed = new URL(raw);
          return ["http:", "https:"].includes(parsed.protocol) ? [parsed.origin] : [];
        } catch {
          return [];
        }
      });
    this.betterAuth = createBetterAuth(store, {
      baseUrl: this.envOrigins[0] ?? `http://${host}:${config.port}`,
      ...(config.betterAuthSecret ? { secret: config.betterAuthSecret } : {}),
      ...(config.sessionTtlDays ? { sessionTtlDays: config.sessionTtlDays } : {}),
      trustedOrigins: () => [
        `http://127.0.0.1:${config.port}`,
        `http://localhost:${config.port}`,
        `http://${host}:${config.port}`,
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        ...this.allPublicOrigins(),
      ],
    });
  }

  private storedPublicOrigins(): string[] {
    let saved: unknown;
    try {
      saved = this.store.settings.get<unknown>("auth.public_origins");
    } catch {
      // Better Auth's async init may invoke trustedOrigins during rapid test/server teardown.
      return [];
    }
    if (!Array.isArray(saved)) return [];
    return saved.filter(
      (item): item is string => typeof item === "string" && item.trim().length > 0,
    );
  }

  allPublicOrigins(): string[] {
    return [...new Set([...this.envOrigins, ...this.storedPublicOrigins()])];
  }

  getSettings() {
    return {
      publicOrigins: this.storedPublicOrigins(),
      envOrigins: this.envOrigins,
    };
  }

  setPublicOrigins(origins: string[]) {
    const normalized: string[] = [];
    for (const raw of origins) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new HttpError(400, "INVALID_PUBLIC_ORIGIN", `公网域名格式不合法：${trimmed}`);
      }
      if (!["http:", "https:"].includes(parsed.protocol)) {
        throw new HttpError(400, "INVALID_PUBLIC_ORIGIN", `仅支持 http/https 协议：${trimmed}`);
      }
      normalized.push(parsed.origin);
    }
    const deduped = [...new Set(normalized)];
    this.store.settings.set("auth.public_origins", deduped);
    this.store.settings.audit("auth.public_origins.updated", { count: deduped.length });
    return {
      publicOrigins: deduped,
      envOrigins: this.envOrigins,
    };
  }

  shouldTrustProxyHeaders(): boolean {
    return this.allPublicOrigins().length > 0;
  }

  isHostAllowed(hostname: string): boolean {
    if (this.localHostnames.has(hostname)) return true;
    for (const raw of this.allPublicOrigins()) {
      try {
        if (new URL(raw).hostname === hostname) return true;
      } catch {
        // Ignore invalid entries.
      }
    }
    return false;
  }

  isOriginAllowed(originUrl: URL): boolean {
    if (this.allPublicOrigins().includes(originUrl.origin)) return true;
    return (
      this.localHostnames.has(originUrl.hostname) &&
      [this.localPort, "5173"].includes(originUrl.port) &&
      ["http:", "https:"].includes(originUrl.protocol)
    );
  }

  async authenticate(request: FastifyRequest): Promise<AuthPrincipal | null> {
    if (request.headers.cookie) {
      try {
        const session = await this.betterAuth.api.getSession({
          headers: toWebHeaders(request),
        });
        if (session?.user) {
          return {
            method: "session",
            user: mapUser(session.user),
          };
        }
      } catch {
        // Invalid or expired session cookie falls through to Bearer check or null.
      }
    }

    if (this.apiToken) {
      const expected = Buffer.from(`Bearer ${this.apiToken}`);
      const actual = Buffer.from(request.headers.authorization ?? "");
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
        const owner = this.store.auth.owner();
        return {
          method: "api_token",
          user: owner ? mapUser(owner) : null,
        };
      }
    }

    return null;
  }

  sessionView(principal: AuthPrincipal | null | undefined): AuthSessionView {
    const owner = this.store.auth.owner();
    return {
      authenticated: Boolean(principal),
      authMethod: principal?.method ?? null,
      user: principal?.user ?? null,
      setupRequired: !owner,
    };
  }

  async setupOwner(
    request: FastifyRequest,
    reply: FastifyReply,
    input: AuthSetupInput,
  ): Promise<AuthSessionView> {
    if (this.store.auth.hasOwner()) {
      throw new HttpError(403, "OWNER_ALREADY_EXISTS", "管理员账号已初始化，请直接登录");
    }
    const result = await this.betterAuth.api.signUpEmail({
      headers: toWebHeaders(request),
      body: {
        name: input.name,
        email: input.email.toLowerCase(),
        password: input.password,
      },
      returnHeaders: true,
    });
    applySetCookies(result.headers, reply);
    const user = mapUser(result.response.user);
    this.webhooks.emit({
      eventType: "owner.initialized",
      severity: "info",
      ip: resolveClientIp(request, this.shouldTrustProxyHeaders()),
      actor: user.email,
      userAgent: String(request.headers["user-agent"] ?? ""),
      detail: `已初始化管理员账号 ${user.email}`,
    });
    return {
      authenticated: true,
      authMethod: "session",
      user,
      setupRequired: false,
    };
  }

  async login(
    request: FastifyRequest,
    reply: FastifyReply,
    input: AuthLoginInput,
  ): Promise<AuthSessionView> {
    const email = input.email.toLowerCase();
    const userAgent = String(request.headers["user-agent"] ?? "");
    const clientIp = resolveClientIp(request, this.shouldTrustProxyHeaders());
    const recentFailures = this.store.audit.countRecentFailedLogins(clientIp, 300);
    if (recentFailures >= 10) {
      reply.header("Retry-After", "300");
      throw new HttpError(429, "TOO_MANY_REQUESTS", "登录失败次数过多，请 5 分钟后再试");
    }
    try {
      const result = await this.betterAuth.api.signInEmail({
        headers: toWebHeaders(request),
        body: {
          email,
          password: input.password,
          rememberMe: input.rememberMe !== false,
        },
        returnHeaders: true,
      });
      applySetCookies(result.headers, reply);
      const user = mapUser(result.response.user);
      this.webhooks.emit({
        eventType: "login.success",
        severity: "info",
        ip: clientIp,
        actor: user.email,
        userAgent,
        detail: `账号 ${user.email} 登录成功`,
      });
      return {
        authenticated: true,
        authMethod: "session",
        user,
        setupRequired: false,
      };
    } catch {
      this.webhooks.recordLoginFailure({
        ip: clientIp,
        actor: email,
        userAgent,
        reason: `账号 ${email} 登录失败（密码错误或账号不存在）`,
      });
      throw new HttpError(401, "INVALID_CREDENTIALS", "邮箱或密码错误");
    }
  }

  async changePassword(
    request: FastifyRequest,
    reply: FastifyReply,
    input: AuthChangePasswordInput,
  ): Promise<void> {
    if (request.authPrincipal?.method !== "session" || !request.authPrincipal.user) {
      throw new HttpError(403, "SESSION_REQUIRED", "请使用账号登录后的会话修改密码");
    }
    const actor = request.authPrincipal.user.email;
    const clientIp = resolveClientIp(request, this.shouldTrustProxyHeaders());
    const userAgent = String(request.headers["user-agent"] ?? "");
    try {
      const result = await this.betterAuth.api.changePassword({
        headers: toWebHeaders(request),
        body: {
          currentPassword: input.currentPassword,
          newPassword: input.newPassword,
          revokeOtherSessions: input.revokeOtherSessions,
        },
        returnHeaders: true,
      });
      applySetCookies(result.headers, reply);
      this.webhooks.emit({
        eventType: "password.changed",
        severity: "warning",
        ip: clientIp,
        actor,
        userAgent,
        detail: input.revokeOtherSessions
          ? `账号 ${actor} 已修改密码，并已使其他会话失效`
          : `账号 ${actor} 已修改密码`,
      });
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "body" in error
          ? (error as { body?: { code?: string } }).body?.code
          : undefined;
      if (code === "INVALID_PASSWORD") {
        throw new HttpError(400, "INVALID_CURRENT_PASSWORD", "当前密码错误");
      }
      if (code === "PASSWORD_TOO_SHORT") {
        throw new HttpError(400, "PASSWORD_TOO_SHORT", "新密码至少需要 8 位字符");
      }
      if (code === "PASSWORD_TOO_LONG") {
        throw new HttpError(400, "PASSWORD_TOO_LONG", "新密码不能超过 128 位字符");
      }
      throw new HttpError(400, "PASSWORD_CHANGE_FAILED", "修改密码失败，请确认当前密码是否正确");
    }
  }

  async logout(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const actor = request.authPrincipal?.user?.email ?? "";
    try {
      const result = await this.betterAuth.api.signOut({
        headers: toWebHeaders(request),
        returnHeaders: true,
      });
      applySetCookies(result.headers, reply);
    } catch {
      // Best-effort sign-out even if cookie was already invalid.
    }
    if (actor) {
      this.webhooks.emit({
        eventType: "logout",
        severity: "info",
        ip: resolveClientIp(request, this.shouldTrustProxyHeaders()),
        actor,
        userAgent: String(request.headers["user-agent"] ?? ""),
        detail: `账号 ${actor} 已退出登录`,
      });
    }
  }
}
