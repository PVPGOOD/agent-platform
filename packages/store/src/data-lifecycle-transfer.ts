import type { DatabaseSync } from "node:sqlite";
import { DOMAIN_VERSIONS_KEY, SPEC_BY_DOMAIN, type DataDomain } from "./data-lifecycle-types.js";

/**
 * Builds cross-instance user UUID reconciliation map during merge imports so identical
 * external `account_id` entries never create duplicate orphaned `platform_users` rows.
 */
export function buildUserMergeMap(
  sql: DatabaseSync,
  incomingAccounts: unknown,
): { userIdMap: Map<string, string>; ambiguousCount: number } {
  const userIdMap = new Map<string, string>();
  if (!Array.isArray(incomingAccounts) || incomingAccounts.length === 0) {
    return { userIdMap, ambiguousCount: 0 };
  }
  const localUserByAccount = new Map<string, string>();
  const localAccts = sql
    .prepare("SELECT account_id, platform_user_id FROM user_accounts")
    .all() as Array<{ account_id: string; platform_user_id: string }>;
  for (const row of localAccts) {
    localUserByAccount.set(row.account_id, row.platform_user_id);
  }
  const candidates = new Map<string, Set<string>>();
  for (const row of incomingAccounts as Array<Record<string, unknown>>) {
    const acctId = typeof row.account_id === "string" ? row.account_id : null;
    const incomingUid = typeof row.platform_user_id === "string" ? row.platform_user_id : null;
    if (!acctId || !incomingUid) continue;
    const localUid = localUserByAccount.get(acctId);
    if (!localUid || localUid === incomingUid) continue;
    let set = candidates.get(incomingUid);
    if (!set) {
      set = new Set<string>();
      candidates.set(incomingUid, set);
    }
    set.add(localUid);
  }
  let ambiguousCount = 0;
  for (const [incomingUid, localSet] of candidates) {
    if (localSet.size === 1) {
      userIdMap.set(incomingUid, [...localSet][0]!);
    } else {
      ambiguousCount += 1;
    }
  }
  return { userIdMap, ambiguousCount };
}

export function remapImportedUserRow(
  table: string,
  row: Record<string, unknown>,
  userIdMap: Map<string, string>,
): { skip: true } | { skip: false; row: Record<string, unknown> } {
  if (userIdMap.size === 0) return { skip: false, row };
  if (table === "platform_users" && typeof row.id === "string" && userIdMap.has(row.id)) {
    return { skip: true };
  }
  if (
    table === "user_accounts" &&
    typeof row.platform_user_id === "string" &&
    userIdMap.has(row.platform_user_id)
  ) {
    return { skip: false, row: { ...row, platform_user_id: userIdMap.get(row.platform_user_id)! } };
  }
  if (table === "user_merge_history") {
    const nextSource =
      typeof row.source_user_id === "string" && userIdMap.has(row.source_user_id)
        ? userIdMap.get(row.source_user_id)!
        : row.source_user_id;
    const nextTarget =
      typeof row.target_user_id === "string" && userIdMap.has(row.target_user_id)
        ? userIdMap.get(row.target_user_id)!
        : row.target_user_id;
    if (nextSource !== row.source_user_id || nextTarget !== row.target_user_id) {
      return {
        skip: false,
        row: { ...row, source_user_id: nextSource, target_user_id: nextTarget },
      };
    }
  }
  if (table === "memory_items" && typeof row.subject === "string" && userIdMap.has(row.subject)) {
    return { skip: false, row: { ...row, subject: userIdMap.get(row.subject)! } };
  }
  if (
    table === "subagent_sessions" &&
    typeof row.actor_id === "string" &&
    userIdMap.has(row.actor_id)
  ) {
    return { skip: false, row: { ...row, actor_id: userIdMap.get(row.actor_id)! } };
  }
  return { skip: false, row };
}

export function applyImportTransaction(
  sql: DatabaseSync,
  domains: readonly DataDomain[],
  domainData: Record<string, Record<string, Array<Record<string, unknown>>>>,
  mode: "merge" | "replace",
  transformRow?: (
    domain: DataDomain,
    table: string,
    row: Record<string, unknown>,
  ) => Record<string, unknown>,
): { byDomain: Record<string, number>; importedRecords: number; warnings: string[] } {
  const warnings: string[] = [];
  const byDomain: Record<string, number> = {};
  let importedRecords = 0;

  if (mode === "replace") {
    const deletedTables = new Set<string>();
    for (const domain of domains) {
      const spec = SPEC_BY_DOMAIN.get(domain)!;
      for (const table of spec.deleteOrder) {
        if (deletedTables.has(table)) continue;
        deletedTables.add(table);
        if (table === "settings") {
          sql.prepare("DELETE FROM settings WHERE key <> ?").run(DOMAIN_VERSIONS_KEY);
        } else {
          sql.prepare(`DELETE FROM ${table}`).run();
        }
      }
    }
  }

  const { userIdMap, ambiguousCount } =
    mode === "merge" && domains.includes("identities")
      ? buildUserMergeMap(sql, domainData.identities?.user_accounts)
      : { userIdMap: new Map<string, string>(), ambiguousCount: 0 };

  if (userIdMap.size > 0) {
    warnings.push(`已按 account_id 将 ${userIdMap.size} 个跨实例重复用户自动归并至本地主用户。`);
  }
  if (ambiguousCount > 0) {
    warnings.push(
      `有 ${ambiguousCount} 个导入用户关联了多个不同的本地用户账号，未自动合并，请在「用户与群管理」中核对。`,
    );
  }

  const memoryItemIdMap = new Map<string, string>();
  let findMemorySlotStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  const stmtCache = new Map<string, ReturnType<DatabaseSync["prepare"]>>();

  for (const domain of domains) {
    const spec = SPEC_BY_DOMAIN.get(domain)!;
    const tables = domainData[domain] ?? {};
    let domainCount = 0;
    for (const table of spec.tables) {
      const rows = tables[table];
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const liveCols = new Set(
        (sql.prepare(`PRAGMA main.table_info(${table})`).all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      for (const rawRow of rows) {
        if (table === "settings" && rawRow.key === DOMAIN_VERSIONS_KEY) continue;
        let row = transformRow ? transformRow(domain, table, rawRow) : rawRow;
        let insertOrIgnore = false;

        const remapped = remapImportedUserRow(table, row, userIdMap);
        if (remapped.skip) continue;
        row = remapped.row;

        if (
          mode === "merge" &&
          table === "memory_items" &&
          typeof row.id === "string" &&
          typeof row.conversation_key === "string" &&
          typeof row.subject === "string" &&
          typeof row.kind === "string" &&
          typeof row.slot === "string"
        ) {
          if (!findMemorySlotStmt) {
            findMemorySlotStmt = sql.prepare(
              "SELECT id FROM memory_items WHERE conversation_key = ? AND subject = ? AND kind = ? AND slot = ?",
            );
          }
          const existing = findMemorySlotStmt.get(
            row.conversation_key,
            row.subject,
            row.kind,
            row.slot,
          ) as { id?: string } | undefined;
          if (existing?.id && existing.id !== row.id) {
            memoryItemIdMap.set(row.id, existing.id);
            continue;
          }
        }

        if (
          (table === "memory_versions" || table === "memory_evidence") &&
          typeof row.item_id === "string" &&
          memoryItemIdMap.has(row.item_id)
        ) {
          row = { ...row, item_id: memoryItemIdMap.get(row.item_id)! };
          insertOrIgnore = true;
        }

        const cols = Object.keys(row).filter((col) => liveCols.has(col));
        if (!cols.length) continue;
        const colSql = cols.map((c) => `"${c}"`).join(", ");
        const cacheKey = `${insertOrIgnore ? "IGN" : "REP"}:${table}:${colSql}`;
        let stmt = stmtCache.get(cacheKey);
        if (!stmt) {
          const placeholders = cols.map(() => "?").join(", ");
          const verb = insertOrIgnore ? "INSERT OR IGNORE" : "INSERT OR REPLACE";
          stmt = sql.prepare(`${verb} INTO "${table}" (${colSql}) VALUES (${placeholders})`);
          stmtCache.set(cacheKey, stmt);
        }
        const values = cols.map((col) => {
          const v = row[col];
          if (v === undefined) return null;
          if (v === null || typeof v === "string" || typeof v === "number") return v;
          if (typeof v === "boolean") return v ? 1 : 0;
          return JSON.stringify(v);
        });
        stmt.run(...values);
        domainCount += 1;
      }
    }
    byDomain[domain] = domainCount;
    importedRecords += domainCount;
  }

  return { byDomain, importedRecords, warnings };
}
