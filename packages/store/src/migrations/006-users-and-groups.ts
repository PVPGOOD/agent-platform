export const usersAndGroupsSchema = `
  INSERT OR IGNORE INTO schema_version VALUES (6);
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
`;
