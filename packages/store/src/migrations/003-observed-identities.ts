export const identitySchema = `
  CREATE TABLE IF NOT EXISTS observed_identities (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    user_id TEXT NOT NULL,
    nickname TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  );
  INSERT OR IGNORE INTO observed_identities (id,platform,user_id,nickname)
    SELECT json_array(platform,user_id), platform,user_id,coalesce(nickname,user_id) FROM (
      SELECT json_extract(data,'$.message.sender.platform') AS platform,
             json_extract(data,'$.message.sender.userId') AS user_id,
             json_extract(data,'$.message.sender.nickname') AS nickname
      FROM messages WHERE json_extract(data,'$.self')=0 ORDER BY rowid DESC
    ) WHERE platform IS NOT NULL AND user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM schema_version WHERE version=3);
  INSERT OR IGNORE INTO schema_version VALUES (3);
`;
