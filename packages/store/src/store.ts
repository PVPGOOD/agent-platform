import { StoreDatabase } from "./database.js";
import { ArchiveRepository } from "./archive.js";
import { RunRepository } from "./runs.js";
import { DeliveryRepository } from "./deliveries.js";
import { SettingsRepository } from "./settings.js";
import { ExecutionRepository } from "./executions.js";
import { MemoryRepository } from "./memory.js";
import { ResearchRepository } from "./research.js";
import type { DeliveryRecord, RunRecord } from "./records.js";

export class PlatformStore {
  private readonly database: StoreDatabase;
  readonly archive: ArchiveRepository;
  readonly runs: RunRepository;
  readonly deliveries: DeliveryRepository;
  readonly settings: SettingsRepository;
  readonly executions: ExecutionRepository;
  readonly memory: MemoryRepository;
  readonly research: ResearchRepository;
  constructor(path: string) {
    this.database = new StoreDatabase(path);
    this.archive = new ArchiveRepository(this.database);
    this.runs = new RunRepository(this.database);
    this.deliveries = new DeliveryRepository(this.database);
    this.settings = new SettingsRepository(this.database);
    this.executions = new ExecutionRepository(this.database);
    this.memory = new MemoryRepository(this.database, this.settings);
    this.research = new ResearchRepository(this.database, path);
  }
  commitOutput(run: RunRecord, delivery: DeliveryRecord | DeliveryRecord[]): void {
    const list = Array.isArray(delivery) ? delivery : [delivery];
    this.database.transaction(() => {
      for (const item of list) this.deliveries.save(item);
      this.runs.write(run);
    });
  }
  close(): void {
    this.research.close();
    this.database.close();
  }
}
