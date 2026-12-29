import { SubagentRepository } from "./subagents.js";
import { StoreDatabase, type StoreDatabaseOptions } from "./database.js";
import { ArchiveRepository } from "./archive.js";
import { RunRepository } from "./runs.js";
import { DeliveryRepository } from "./deliveries.js";
import { SettingsRepository } from "./settings.js";
import { ExecutionRepository } from "./executions.js";
import { MemoryRepository } from "./memory.js";
import { ResearchRepository } from "./research.js";
import { UsersRepository } from "./users.js";
import { GroupsRepository } from "./groups.js";
import { UsageRepository } from "./usage.js";
import { KnowledgeRepository } from "./knowledge.js";
import { DataLifecycleRepository } from "./data-lifecycle.js";
import { AuthRepository } from "./auth.js";
import { AuditRepository } from "./audit.js";
import { WebhookRepository } from "./webhooks.js";
import { ColdChatArchive } from "./cold-chat.js";
import { BUILTIN_DATA_MIGRATION_JOBS } from "./data-jobs.js";
import { DataMigrationRunner, type StoreMigrationOptions } from "./migrate/index.js";
import type { DeliveryRecord, RunRecord } from "./records.js";

export class PlatformStore {
  private readonly database: StoreDatabase;
  readonly archive: ArchiveRepository;
  readonly runs: RunRepository;
  readonly deliveries: DeliveryRepository;
  readonly settings: SettingsRepository;
  readonly users: UsersRepository;
  readonly groups: GroupsRepository;
  readonly executions: ExecutionRepository;
  readonly memory: MemoryRepository;
  readonly research: ResearchRepository;
  readonly usage: UsageRepository;
  readonly subagents: SubagentRepository;
  readonly knowledge: KnowledgeRepository;
  readonly data: DataLifecycleRepository;
  readonly auth: AuthRepository;
  readonly audit: AuditRepository;
  readonly webhooks: WebhookRepository;
  readonly dataMigrations: DataMigrationRunner;
  readonly coldChat: ColdChatArchive;
  constructor(path: string, options?: StoreDatabaseOptions) {
    this.database = new StoreDatabase(path, options);
    this.settings = new SettingsRepository(this.database);
    this.users = new UsersRepository(this.database, this.settings);
    this.groups = new GroupsRepository(this.database, this.settings);
    this.coldChat = new ColdChatArchive(this.database, path);
    this.archive = new ArchiveRepository(this.database, this.users, this.groups, this.coldChat);
    this.runs = new RunRepository(this.database, this.users);
    this.deliveries = new DeliveryRepository(this.database);
    this.executions = new ExecutionRepository(this.database);
    this.memory = new MemoryRepository(this.database, this.settings, this.users);
    this.research = new ResearchRepository(this.database, path);
    this.usage = new UsageRepository(this.database);
    this.subagents = new SubagentRepository(this.database);
    this.knowledge = new KnowledgeRepository(this.database);
    this.data = new DataLifecycleRepository(this.database, path, this.coldChat);
    this.auth = new AuthRepository(this.database);
    this.audit = new AuditRepository(this.database);
    this.webhooks = new WebhookRepository(this.database);
    this.dataMigrations = new DataMigrationRunner(this.database);
    if (!options?.readOnly) {
      for (const job of BUILTIN_DATA_MIGRATION_JOBS) {
        this.dataMigrations.register(job);
      }
    }
  }
  get migrationStatus() {
    return this.database.migrationStatus;
  }
  commitOutput(
    run: RunRecord,
    delivery: DeliveryRecord | DeliveryRecord[],
    knowledgeQuestion?: string,
  ): void {
    const list = Array.isArray(delivery) ? delivery : [delivery];
    this.database.transaction(() => {
      for (const item of list) this.deliveries.save(item);
      this.runs.write(run);
      if (knowledgeQuestion) this.knowledge.recordAnswer(run, knowledgeQuestion);
    });
  }
  close(): void {
    this.research.close();
    this.database.close();
  }
}
