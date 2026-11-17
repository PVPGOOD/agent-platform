import { now } from "@agent-platform/protocol";
import type { StoreDatabase } from "./database.js";
import type { ExecutionNode } from "./records.js";

export class ExecutionRepository {
  constructor(private readonly db: StoreDatabase) {}
  save(node: ExecutionNode): void {
    this.db.sql
      .prepare(
        "INSERT INTO execution_nodes VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(node.id, node.runId, JSON.stringify(node));
  }
  list(runId: string): ExecutionNode[] {
    return this.db.sql
      .prepare("SELECT data FROM execution_nodes WHERE run_id=? ORDER BY rowid")
      .all(runId)
      .map((row) => JSON.parse(String(row.data)) as ExecutionNode);
  }
  interrupt(runId: string): void {
    for (const node of this.list(runId)) {
      if (node.state !== "running") continue;
      node.state = "failed";
      node.endedAt = now();
      node.error = "进程中断；此节点未完整提交，未自动重试";
      node.durationMs = new Date(node.endedAt).getTime() - new Date(node.startedAt).getTime();
      this.save(node);
    }
  }
}
