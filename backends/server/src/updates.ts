import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { updateStatusSchema, type UpdateStatus } from "@agent-platform/api-contracts";

export interface UpdateControl {
  status(): Promise<UpdateStatus>;
  requestCheck(): boolean;
}

export function managedUpdates(directory: string, version: string): UpdateControl {
  return {
    async status() {
      try {
        const data: unknown = JSON.parse(await readFile(join(directory, "status.json"), "utf8"));
        return { ...updateStatusSchema.parse(data), version };
      } catch {
        return { version, targetVersion: null, checkedAt: null, state: "ready" };
      }
    },
    requestCheck() {
      if (!process.connected || !process.send) return false;
      process.send({ type: "check-update" }, () => {});
      return true;
    },
  };
}
