export const executionSchema = `
  CREATE TABLE IF NOT EXISTS execution_nodes (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES runs(id),
    data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS execution_nodes_run ON execution_nodes(run_id);
  INSERT OR IGNORE INTO schema_version VALUES (2);
`;
