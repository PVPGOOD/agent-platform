import { randomBytes } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { betterAuth } from "better-auth";
import {
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
  CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from "kysely";
import type { PlatformStore } from "@agent-platform/store";

class NodeSqliteConnection implements DatabaseConnection {
  constructor(private readonly db: DatabaseSync) {}

  async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
    const stmt = this.db.prepare(compiledQuery.sql);
    const params = compiledQuery.parameters as SQLInputValue[];
    if (stmt.columns().length > 0) {
      const rows = stmt.all(...params) as R[];
      return { rows };
    }
    const result = stmt.run(...params);
    return {
      rows: [],
      numAffectedRows: BigInt(result.changes ?? 0),
      ...(result.lastInsertRowid !== undefined
        ? { insertId: BigInt(result.lastInsertRowid) }
        : {}),
    };
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    throw new Error("Streaming queries are not supported by the node:sqlite adapter");
  }
}

class NodeSqliteDriver implements Driver {
  private readonly connection: NodeSqliteConnection;

  constructor(private readonly db: DatabaseSync) {
    this.connection = new NodeSqliteConnection(db);
  }

  async init(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection;
  }
  async beginTransaction(connection: DatabaseConnection, _settings: TransactionSettings) {
    await connection.executeQuery(CompiledQuery.raw("BEGIN IMMEDIATE"));
  }
  async commitTransaction(connection: DatabaseConnection) {
    await connection.executeQuery(CompiledQuery.raw("COMMIT"));
  }
  async rollbackTransaction(connection: DatabaseConnection) {
    await connection.executeQuery(CompiledQuery.raw("ROLLBACK"));
  }
  async releaseConnection(): Promise<void> {}
  async destroy(): Promise<void> {
    // Lifecycle is owned by PlatformStore.
  }
}

function createNodeSqliteDialect(db: DatabaseSync): Dialect {
  return {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new NodeSqliteDriver(db),
    createIntrospector: (kysely) => new SqliteIntrospector(kysely),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  };
}

function resolveAuthSecret(store: PlatformStore, explicitSecret?: string): string {
  if (explicitSecret && explicitSecret.trim().length >= 32) return explicitSecret.trim();
  const saved = store.settings.get<string>("auth.better_auth_secret");
  if (typeof saved === "string" && saved.length >= 32) return saved;
  const generated = randomBytes(32).toString("base64url");
  store.settings.set("auth.better_auth_secret", generated);
  return generated;
}

export function createBetterAuth(
  store: PlatformStore,
  options: {
    baseUrl?: string;
    secret?: string;
    sessionTtlDays?: number;
    trustedOrigins?: string[] | (() => string[]);
  },
) {
  const db = new Kysely<unknown>({
    dialect: createNodeSqliteDialect(store.auth.rawDatabase()),
  });
  const secret = resolveAuthSecret(store, options.secret);
  const ttlSeconds = Math.max(1, options.sessionTtlDays ?? 14) * 24 * 60 * 60;
  return betterAuth({
    database: { db, type: "sqlite" },
    secret,
    baseURL: options.baseUrl ?? "http://127.0.0.1:3100",
    basePath: "/api/v1/auth/better",
    trustedOrigins:
      typeof options.trustedOrigins === "function"
        ? async () => (options.trustedOrigins as () => string[])()
        : (options.trustedOrigins ?? [
            "http://127.0.0.1:3100",
            "http://localhost:3100",
            "http://127.0.0.1:5173",
            "http://localhost:5173",
          ]),
    emailAndPassword: {
      enabled: true,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    session: {
      expiresIn: ttlSeconds,
      updateAge: 24 * 60 * 60,
    },
    advanced: {
      cookiePrefix: "ap",
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
    },
  });
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuth>;
