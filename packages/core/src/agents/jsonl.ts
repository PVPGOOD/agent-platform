export interface JsonlSchema<T> {
  safeParse(input: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] };
      };
}

export interface JsonlParseResult<T> {
  items: T[];
  skipped: number;
  invalidLines: number;
  errors: string[];
}

/**
 * Strict JSONL parser: one standalone JSON object per non-empty line.
 * Intentionally rejects legacy `{"items":[...]}` wrappers and multi-line JSON blobs.
 * Single-line code fences (` ```jsonl ... ``` `) are stripped for model robustness.
 */
export function parseJsonl<T>(
  raw: string,
  schema: JsonlSchema<T>,
  options?: { maxItems?: number | undefined; allowSkipAction?: boolean | undefined },
): JsonlParseResult<T> {
  const maxItems = options?.maxItems ?? 64;
  const allowSkipAction = options?.allowSkipAction ?? false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "[]" || trimmed.toLowerCase() === "none") {
    return { items: [], skipped: 0, invalidLines: 0, errors: [] };
  }
  const fenced = trimmed.match(/```(?:jsonl|ndjson|json)?\s*\r?\n([\s\S]*?)\r?\n?```/i);
  const body = (fenced ? fenced[1]! : trimmed).trim();
  if (!body || body === "[]") {
    return { items: [], skipped: 0, invalidLines: 0, errors: [] };
  }

  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("```") && !line.startsWith("//"));

  const items: T[] = [];
  let skipped = 0;
  let invalidLines = 0;
  const errors: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (!line.startsWith("{") || !line.endsWith("}")) {
      invalidLines++;
      if (errors.length < 5) errors.push(`line ${idx + 1}: not a single-line JSON object`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      invalidLines++;
      if (errors.length < 5) {
        errors.push(`line ${idx + 1}: ${error instanceof Error ? error.message : "invalid JSON"}`);
      }
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      invalidLines++;
      if (errors.length < 5) errors.push(`line ${idx + 1}: expected JSON object`);
      continue;
    }
    if ("items" in parsed && Array.isArray((parsed as { items?: unknown }).items)) {
      invalidLines++;
      if (errors.length < 5)
        errors.push(`line ${idx + 1}: legacy {"items":[...]} wrapper rejected`);
      continue;
    }
    if (allowSkipAction && (parsed as { action?: unknown }).action === "skip") {
      skipped++;
      continue;
    }
    const checked = schema.safeParse(parsed);
    if (!checked.success) {
      invalidLines++;
      if (errors.length < 5) {
        errors.push(
          `line ${idx + 1}: ${checked.error.issues.map((i) => `${i.path.join(".")}:${i.message}`).join(", ")}`,
        );
      }
      continue;
    }
    if (items.length < maxItems) items.push(checked.data);
  }

  return { items, skipped, invalidLines, errors };
}

/**
 * Serializes records as strict single-line JSONL (one compact JSON object per line).
 */
export function formatJsonl(records: readonly unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n");
}
