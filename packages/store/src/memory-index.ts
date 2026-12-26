import type { DatabaseSync } from "node:sqlite";
import GraphModule from "graphology";

type GraphLike = {
  hasNode(key: string): boolean;
  addNode(key: string, attrs?: Record<string, unknown>): void;
  dropNode(key: string): void;
  hasEdge(source: string, target: string): boolean;
  addEdge(source: string, target: string): void;
  neighbors(key: string): string[];
  degree(key: string): number;
  getNodeAttributes(key: string): Record<string, unknown>;
  clear(): void;
};
const GraphCtor = (
  "default" in GraphModule ? (GraphModule as { default: unknown }).default : GraphModule
) as new (options: { type: string; multi: boolean }) => GraphLike;

export interface VectorHit {
  itemId: string;
  distance: number;
}

export interface GraphNeighbor {
  itemId: string;
  score: number;
  sharedKeys: string[];
}

export interface MemoryGraphNodeInput {
  id: string;
  subject: string;
  slot: string;
  tags: readonly string[];
}

/**
 * Pure dimensionless Reciprocal Rank Fusion (RRF).
 * Combines arbitrary ranked ID lists (e.g. FTS5, sqlite-vec, graphology, recency)
 * without fragile score-scale normalization.
 */
export function fuseRrf(
  rankings: readonly (readonly string[])[],
  options?: { k?: number | undefined; weights?: readonly number[] | undefined },
): { id: string; score: number }[] {
  const k = options?.k ?? 60;
  const scores = new Map<string, number>();
  for (let listIdx = 0; listIdx < rankings.length; listIdx++) {
    const list = rankings[listIdx]!;
    const weight = options?.weights?.[listIdx] ?? 1;
    if (weight <= 0) continue;
    for (let rank = 0; rank < list.length; rank++) {
      const id = list[rank]!;
      scores.set(id, (scores.get(id) ?? 0) + weight / (k + rank + 1));
    }
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

function toVectorBlob(vector: readonly number[] | Float32Array): {
  blob: Uint8Array;
  dims: number;
} {
  const arr = vector instanceof Float32Array ? vector : new Float32Array(vector);
  return {
    blob: new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength),
    dims: arr.length,
  };
}

/**
 * Minimal unopinionated `sqlite-vec` wrapper mounted directly on the host `node:sqlite` connection.
 * Automatically degrades to no-op when `sqlite-vec` is unavailable.
 */
export class MemoryVectorIndex {
  private dims: number | null = null;

  constructor(
    private readonly sql: DatabaseSync,
    readonly available: boolean,
  ) {}

  private ensureMeta(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS memory_vec_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    );
  }

  private readStoredDims(): number | null {
    if (this.dims !== null) return this.dims;
    try {
      const hasMeta = this.sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_vec_meta'")
        .get();
      if (!hasMeta) return null;
      const row = this.sql.prepare("SELECT value FROM memory_vec_meta WHERE key='dims'").get() as
        { value: string } | undefined;
      const parsed = row ? Number(row.value) : NaN;
      if (Number.isInteger(parsed) && parsed > 0) {
        this.dims = parsed;
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }

  private ensureTable(dims: number): void {
    if (!this.available) return;
    const stored = this.readStoredDims();
    if (stored === dims) return;
    if (stored !== null && stored !== dims) {
      // Embedding model dimension changed — rebuild clean virtual table.
      this.sql.exec("DROP TABLE IF EXISTS memory_vec;");
    }
    this.sql.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(item_id TEXT PRIMARY KEY, embedding float[${Math.floor(dims)}]);`,
    );
    this.ensureMeta();
    this.sql
      .prepare(
        "INSERT INTO memory_vec_meta (key, value) VALUES ('dims', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(String(Math.floor(dims)));
    this.dims = Math.floor(dims);
  }

  dimension(): number | null {
    return this.available ? this.readStoredDims() : null;
  }

  upsert(itemId: string, embedding: readonly number[] | Float32Array): boolean {
    if (!this.available) return false;
    const { blob, dims } = toVectorBlob(embedding);
    if (dims <= 0) return false;
    this.ensureTable(dims);
    this.sql.prepare("DELETE FROM memory_vec WHERE item_id = ?").run(itemId);
    this.sql.prepare("INSERT INTO memory_vec (item_id, embedding) VALUES (?, ?)").run(itemId, blob);
    return true;
  }

  remove(itemId: string): void {
    if (!this.available || this.readStoredDims() === null) return;
    try {
      this.sql.prepare("DELETE FROM memory_vec WHERE item_id = ?").run(itemId);
    } catch {
      // Ignore if virtual table does not exist yet.
    }
  }

  clear(): void {
    if (!this.available) return;
    try {
      this.sql.exec("DROP TABLE IF EXISTS memory_vec;");
      this.sql.exec("DROP TABLE IF EXISTS memory_vec_meta;");
      this.dims = null;
    } catch {
      // Best-effort cleanup.
    }
  }

  search(queryEmbedding: readonly number[] | Float32Array, limit = 16): VectorHit[] {
    if (!this.available) return [];
    const stored = this.readStoredDims();
    const { blob, dims } = toVectorBlob(queryEmbedding);
    if (stored === null || dims !== stored) return [];
    const k = Math.max(1, Math.min(200, Math.floor(limit)));
    try {
      const rows = this.sql
        .prepare(
          "SELECT item_id AS itemId, distance FROM memory_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance ASC",
        )
        .all(blob, k) as { itemId: string; distance: number }[];
      return rows.map((row) => ({ itemId: String(row.itemId), distance: Number(row.distance) }));
    } catch {
      return [];
    }
  }
}

/**
 * Unopinionated in-memory `graphology` association index connecting memory items
 * through shared tags and normalized slot stems for 1-hop associative expansion.
 */
export class MemoryGraphIndex {
  private readonly graph: GraphLike = new GraphCtor({ type: "undirected", multi: false });

  private itemNodeKey(id: string): string {
    return `item:${id}`;
  }

  private conceptKeys(item: MemoryGraphNodeInput): string[] {
    const keys = new Set<string>();
    const slotKey = item.slot.trim().toLowerCase();
    if (slotKey.length >= 2) keys.add(`slot:${slotKey}`);
    for (const rawTag of item.tags) {
      const tag = rawTag.trim().toLowerCase();
      if (tag.length >= 2) keys.add(`tag:${tag}`);
    }
    return [...keys];
  }

  upsert(item: MemoryGraphNodeInput): void {
    const nodeKey = this.itemNodeKey(item.id);
    if (this.graph.hasNode(nodeKey)) {
      this.remove(item.id);
    }
    this.graph.addNode(nodeKey, { kind: "item", itemId: item.id, subject: item.subject });
    for (const concept of this.conceptKeys(item)) {
      if (!this.graph.hasNode(concept)) {
        this.graph.addNode(concept, { kind: "concept", label: concept });
      }
      if (!this.graph.hasEdge(nodeKey, concept)) {
        this.graph.addEdge(nodeKey, concept);
      }
    }
  }

  remove(itemId: string): void {
    const nodeKey = this.itemNodeKey(itemId);
    if (!this.graph.hasNode(nodeKey)) return;
    const neighbors = this.graph.neighbors(nodeKey);
    this.graph.dropNode(nodeKey);
    // Prune orphan concept nodes so memory stays tight.
    for (const concept of neighbors) {
      if (this.graph.hasNode(concept) && this.graph.degree(concept) === 0) {
        this.graph.dropNode(concept);
      }
    }
  }

  clear(): void {
    this.graph.clear();
  }

  /**
   * Finds 1-hop related memory items sharing tags/slots with `seedIds`.
   * Respects `allowedIds` so privacy/isolation boundaries are strictly enforced.
   */
  expandNeighbors(
    seedIds: readonly string[],
    options?: { allowedIds?: ReadonlySet<string>; limit?: number | undefined },
  ): GraphNeighbor[] {
    const seeds = new Set(seedIds);
    const limit = options?.limit ?? 8;
    const scoreMap = new Map<string, { score: number; keys: Set<string> }>();

    for (const seedId of seedIds) {
      const seedNode = this.itemNodeKey(seedId);
      if (!this.graph.hasNode(seedNode)) continue;
      for (const concept of this.graph.neighbors(seedNode)) {
        const degree = this.graph.degree(concept);
        // Down-weight overly generic tags that connect dozens of unrelated memories.
        const idf = 1 / Math.log2(2 + Math.max(1, degree));
        for (const neighborNode of this.graph.neighbors(concept)) {
          const attrs = this.graph.getNodeAttributes(neighborNode) as {
            kind?: string;
            itemId?: string;
          };
          if (attrs.kind !== "item" || !attrs.itemId) continue;
          if (seeds.has(attrs.itemId)) continue;
          if (options?.allowedIds && !options.allowedIds.has(attrs.itemId)) continue;
          let entry = scoreMap.get(attrs.itemId);
          if (!entry) {
            entry = { score: 0, keys: new Set() };
            scoreMap.set(attrs.itemId, entry);
          }
          entry.score += idf;
          entry.keys.add(concept);
        }
      }
    }

    return [...scoreMap.entries()]
      .map(([itemId, info]) => ({
        itemId,
        score: Math.round(info.score * 1000) / 1000,
        sharedKeys: [...info.keys],
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}
