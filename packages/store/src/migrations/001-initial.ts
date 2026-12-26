import type { SchemaMigration } from "../migrate/types.js";

/**
 * Consolidated v1 baseline schema representing the complete platform database.
 * Uses `schema_migrations` as the single source of truth (no legacy `schema_version` table).
 * Do NOT edit after release; add new versioned migrations (v2, v3, ...) instead.
 */
export const initialSchema = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    app_version TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS data_migrations (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    cursor TEXT,
    processed_rows INTEGER NOT NULL DEFAULT 0,
    total_rows INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    started_at TEXT,
    updated_at TEXT NOT NULL,
    finished_at TEXT
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS connectors (
    id TEXT PRIMARY KEY,
    ack INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS events (
    connector_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY(connector_id, seq)
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    connector_id TEXT NOT NULL,
    external_id TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    data TEXT NOT NULL,
    sent_at TEXT,
    day_key TEXT,
    cold_ref TEXT,
    memory_badge TEXT,
    UNIQUE(connector_id, conversation_key, external_id)
  );
  CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_key);
  CREATE INDEX IF NOT EXISTS idx_messages_day ON messages(day_key);
  CREATE INDEX IF NOT EXISTS idx_messages_conv_day ON messages(conversation_key, day_key);

  CREATE TABLE IF NOT EXISTS tickets (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    creator TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL UNIQUE REFERENCES messages(id),
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS deliveries_run_state ON deliveries(json_extract(data,'$.runId'),json_extract(data,'$.state'));
  CREATE INDEX IF NOT EXISTS knowledge_deliveries_run ON deliveries(json_extract(data, '$.runId'));

  CREATE TABLE IF NOT EXISTS execution_nodes (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS execution_nodes_run ON execution_nodes(run_id);

  CREATE TABLE IF NOT EXISTS subagent_sessions (
    id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id),
    conversation_key TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    PRIMARY KEY(id, run_id)
  );
  CREATE INDEX IF NOT EXISTS subagent_owner ON subagent_sessions(conversation_key, actor_id, closed);
  CREATE INDEX IF NOT EXISTS subagent_run ON subagent_sessions(run_id);

  CREATE TABLE IF NOT EXISTS cold_archive_chunks (
    domain TEXT NOT NULL,
    day_key TEXT NOT NULL,
    file_path TEXT NOT NULL,
    rows INTEGER NOT NULL,
    raw_bytes INTEGER NOT NULL,
    compressed_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    conversations TEXT NOT NULL DEFAULT '[]',
    archived_at TEXT NOT NULL,
    PRIMARY KEY (domain, day_key)
  );
  CREATE INDEX IF NOT EXISTS idx_cold_archive_day ON cold_archive_chunks(day_key DESC);

  CREATE TABLE IF NOT EXISTS memory_items (
    id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    subject TEXT NOT NULL,
    kind TEXT NOT NULL,
    slot TEXT NOT NULL,
    horizon TEXT NOT NULL DEFAULT 'long',
    activation TEXT NOT NULL DEFAULT 'global',
    scope_mode TEXT NOT NULL DEFAULT 'global',
    tags TEXT NOT NULL DEFAULT '[]',
    meta_version INTEGER NOT NULL DEFAULT 0,
    UNIQUE(conversation_key, subject, kind, slot)
  );

  CREATE TABLE IF NOT EXISTS memory_versions (
    item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL,
    source TEXT NOT NULL,
    evidence_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    valid_from TEXT NOT NULL,
    valid_to TEXT,
    PRIMARY KEY(item_id, revision),
    UNIQUE(item_id, evidence_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS memory_current ON memory_versions(item_id) WHERE valid_to IS NULL;

  CREATE TABLE IF NOT EXISTS memory_evidence (
    item_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    PRIMARY KEY(item_id, revision, message_id),
    FOREIGN KEY(item_id, revision) REFERENCES memory_versions(item_id, revision) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS session_digests (
    id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    start_message_id TEXT NOT NULL,
    end_message_id TEXT NOT NULL,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    message_count INTEGER NOT NULL,
    speakers TEXT NOT NULL DEFAULT '[]',
    topic TEXT NOT NULL,
    summary TEXT NOT NULL,
    evidence_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_session_digests_conv ON session_digests(conversation_key, end_at DESC);

  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    item_id UNINDEXED,
    slot,
    tags,
    content,
    tokenize = 'trigram'
  );

  CREATE TABLE IF NOT EXISTS research_records (
    id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    run_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    query TEXT NOT NULL DEFAULT '',
    urls TEXT NOT NULL DEFAULT '[]',
    title TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    searchable_text TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    lines INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_research_records_conv ON research_records(conversation_key, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_research_records_created ON research_records(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_research_records_tool ON research_records(tool, created_at DESC);
  CREATE INDEX IF NOT EXISTS knowledge_research_run ON research_records(run_id, conversation_key);

  CREATE TABLE IF NOT EXISTS research_tainted_turns (
    run_id TEXT PRIMARY KEY,
    conversation_key TEXT NOT NULL,
    trigger_message_id TEXT NOT NULL,
    reply_external_ids TEXT NOT NULL DEFAULT '[]',
    record_ids TEXT NOT NULL DEFAULT '[]',
    compacted_summary TEXT,
    compacted_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tainted_conv ON research_tainted_turns(conversation_key, created_at DESC);

  CREATE TABLE IF NOT EXISTS platform_users (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    notes TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_accounts (
    account_id TEXT PRIMARY KEY,
    platform_user_id TEXT NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    external_user_id TEXT NOT NULL,
    nickname TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS user_accounts_by_user ON user_accounts(platform_user_id);

  CREATE TABLE IF NOT EXISTS platform_groups (
    conversation_key TEXT PRIMARY KEY,
    connector_id TEXT NOT NULL,
    platform TEXT NOT NULL,
    external_group_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    name_locked INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    update_notices INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    last_active_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS group_members (
    conversation_key TEXT NOT NULL REFERENCES platform_groups(conversation_key) ON DELETE CASCADE,
    account_id TEXT NOT NULL,
    group_role TEXT,
    last_seen_at TEXT NOT NULL,
    PRIMARY KEY(conversation_key, account_id)
  );
  CREATE INDEX IF NOT EXISTS group_members_by_account ON group_members(account_id);

  CREATE TABLE IF NOT EXISTS user_merge_history (
    id TEXT PRIMARY KEY,
    target_user_id TEXT NOT NULL,
    target_name TEXT NOT NULL,
    source_user_id TEXT NOT NULL,
    source_user_snapshot TEXT NOT NULL,
    moved_account_id TEXT NOT NULL,
    moved_account_label TEXT NOT NULL,
    moved_memories TEXT NOT NULL,
    consolidation_snapshot TEXT,
    created_at TEXT NOT NULL,
    undone_at TEXT
  );

  CREATE TABLE IF NOT EXISTS llm_usage_events (
    id TEXT PRIMARY KEY,
    execution_node_id TEXT UNIQUE,
    run_id TEXT,
    conversation_key TEXT,
    connector_id TEXT,
    platform TEXT NOT NULL DEFAULT 'system',
    agent_id TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'unknown',
    source TEXT NOT NULL DEFAULT 'runtime',
    provider_id TEXT,
    model_id TEXT,
    remote_model_id TEXT,
    state TEXT NOT NULL DEFAULT 'done',
    simulated INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    ttft_ms INTEGER,
    duration_ms INTEGER,
    input_tokens INTEGER,
    output_tokens INTEGER,
    cached_input_tokens INTEGER,
    estimated INTEGER NOT NULL DEFAULT 0,
    agent_execution_id TEXT,
    has_thinking INTEGER NOT NULL DEFAULT 0,
    ttft_includes_thinking INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS llm_usage_by_agent ON llm_usage_events(agent_id);
  CREATE INDEX IF NOT EXISTS llm_usage_by_conversation ON llm_usage_events(conversation_key);
  CREATE INDEX IF NOT EXISTS llm_usage_by_model ON llm_usage_events(provider_id, remote_model_id);
  CREATE INDEX IF NOT EXISTS llm_usage_by_started ON llm_usage_events(started_at);

  CREATE TABLE IF NOT EXISTS knowledge_feed_status (
    source_id TEXT PRIMARY KEY,
    checked_at TEXT NOT NULL,
    succeeded_at TEXT,
    error TEXT
  );

  CREATE TABLE IF NOT EXISTS knowledge_articles (
    url TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    source_name TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    tags TEXT NOT NULL,
    published_at TEXT,
    indexed_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS knowledge_answers (
    run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    conversation_key TEXT NOT NULL,
    question TEXT NOT NULL,
    summary TEXT NOT NULL,
    citations TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS knowledge_answers_scope ON knowledge_answers(conversation_key, indexed_at);

  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_api_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    route TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    duration_ms REAL NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    auth_method TEXT NOT NULL DEFAULT 'anonymous',
    actor TEXT NOT NULL DEFAULT '',
    error_code TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS audit_api_requests_ts ON audit_api_requests(ts DESC);
  CREATE INDEX IF NOT EXISTS audit_api_requests_route ON audit_api_requests(route, ts DESC);
  CREATE INDEX IF NOT EXISTS audit_api_requests_status ON audit_api_requests(status_code, ts DESC);

  CREATE TABLE IF NOT EXISTS security_events (
    id TEXT PRIMARY KEY,
    ts TEXT NOT NULL,
    event_type TEXT NOT NULL,
    severity TEXT NOT NULL,
    ip TEXT NOT NULL DEFAULT '',
    actor TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS security_events_ts ON security_events(ts DESC);
  CREATE INDEX IF NOT EXISTS security_events_type_ip_ts ON security_events(event_type, ip, ts DESC);

  CREATE TABLE IF NOT EXISTS webhook_endpoints (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'generic',
    secret TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    events TEXT NOT NULL DEFAULT '[]',
    brute_force_threshold INTEGER NOT NULL DEFAULT 5,
    brute_force_window_sec INTEGER NOT NULL DEFAULT 300,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    status TEXT NOT NULL,
    http_status INTEGER,
    error TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS webhook_deliveries_ts ON webhook_deliveries(created_at DESC);

  CREATE TABLE IF NOT EXISTS "user" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL UNIQUE,
    "emailVerified" INTEGER NOT NULL DEFAULT 0,
    "image" TEXT,
    "createdAt" INTEGER NOT NULL,
    "updatedAt" INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "session" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    "token" TEXT NOT NULL UNIQUE,
    "createdAt" INTEGER NOT NULL,
    "updatedAt" INTEGER NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session"("userId");

  CREATE TABLE IF NOT EXISTS "account" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" INTEGER,
    "refreshTokenExpiresAt" INTEGER,
    "scope" TEXT,
    "password" TEXT,
    "createdAt" INTEGER NOT NULL,
    "updatedAt" INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account"("userId");

  CREATE TABLE IF NOT EXISTS "verification" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" INTEGER NOT NULL,
    "createdAt" INTEGER NOT NULL,
    "updatedAt" INTEGER NOT NULL
  );
`;

export const migration001Initial: SchemaMigration = {
  version: 1,
  name: "001_initial",
  checksumInput: `1:001_initial:${initialSchema}`,
  up(ctx) {
    ctx.exec(initialSchema);
  },
  verify(sql) {
    for (const table of [
      "schema_migrations",
      "data_migrations",
      "settings",
      "messages",
      "runs",
      "session_digests",
      "memory_fts",
    ]) {
      const ok = sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      if (!ok) {
        throw new Error(`Baseline schema missing required table: ${table}`);
      }
    }
  },
};
