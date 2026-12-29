/**
 * Tool-level read/write bucket scheduler.
 *
 * Groups consecutive read-only tool calls into parallel batches (up to `maxConcurrency`)
 * while preserving strict sequential barriers around side-effecting / mutating calls
 * so read+write calls emitted in the same LLM turn never race against shared workspace state.
 */

export interface ToolBatchStage<T> {
  readonly parallel: boolean;
  readonly items: readonly T[];
}

export function partitionToolBatch<T>(
  items: readonly T[],
  isReadOnly: (item: T) => boolean,
): ToolBatchStage<T>[] {
  const stages: ToolBatchStage<T>[] = [];
  let readBucket: T[] = [];

  const flushReads = () => {
    if (readBucket.length > 0) {
      stages.push({ parallel: readBucket.length > 1, items: readBucket });
      readBucket = [];
    }
  };

  for (const item of items) {
    if (isReadOnly(item)) {
      readBucket.push(item);
    } else {
      flushReads();
      stages.push({ parallel: false, items: [item] });
    }
  }
  flushReads();
  return stages;
}

export async function runToolBatchStages<T>(
  stages: readonly ToolBatchStage<T>[],
  maxConcurrency: number,
  execute: (item: T) => Promise<void>,
): Promise<void> {
  const cap = Math.max(1, maxConcurrency);
  for (const stage of stages) {
    if (!stage.parallel || stage.items.length <= 1) {
      for (const item of stage.items) {
        await execute(item);
      }
      continue;
    }
    const concurrency = Math.min(cap, stage.items.length);
    let nextIndex = 0;
    const worker = async () => {
      while (true) {
        const item = stage.items[nextIndex++];
        if (!item) return;
        await execute(item);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }
}
