import type { StoreDatabase } from "./database.js";
import type { DeliveryRecord } from "./records.js";

export class DeliveryRepository {
  constructor(private readonly db: StoreDatabase) {}
  list(): DeliveryRecord[] {
    return this.db.sql
      .prepare("SELECT data FROM deliveries ORDER BY rowid")
      .all()
      .map((row) => JSON.parse(String(row.data)) as DeliveryRecord);
  }
  forRun(runId: string): DeliveryRecord[] {
    return this.db.sql
      .prepare("SELECT data FROM deliveries WHERE json_extract(data,'$.runId')=? ORDER BY rowid")
      .all(runId)
      .map((row) => JSON.parse(String(row.data)) as DeliveryRecord);
  }
  save(delivery: DeliveryRecord): void {
    this.db.sql
      .prepare(
        "INSERT INTO deliveries VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      )
      .run(delivery.id, JSON.stringify(delivery));
  }
  runForMessage(
    connectorId: string,
    platform: string,
    conversationId: string,
    messageId: string,
  ): string | undefined {
    const row = this.db.sql
      .prepare(
        "SELECT json_extract(data,'$.runId') AS run_id FROM deliveries WHERE json_extract(data,'$.connectorId')=? AND json_extract(data,'$.messageId')=? AND json_extract(data,'$.action.payload.conversation.platform')=? AND json_extract(data,'$.action.payload.conversation.conversationId')=? LIMIT 1",
      )
      .get(connectorId, messageId, platform, conversationId);
    return row ? String(row.run_id) : undefined;
  }
}
