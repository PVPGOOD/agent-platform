import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  updateStatusSchema,
  type UpdateAction,
  type UpdateStatus,
} from "@agent-platform/api-contracts";
import { z } from "zod";

const releaseInfo = z.strictObject({
  version: z.string().regex(/^v\d+\.\d+\.\d+$/),
  newer: z.boolean(),
  blocked: z.enum(["failed", "cancelled", "reverted"]).nullable().optional(),
  checkedAt: z.iso.datetime(),
});

export interface UpdateControl {
  status(): Promise<UpdateStatus>;
  requestCheck(): boolean;
  control?(action: UpdateAction | "check"): Promise<boolean>;
  inspect?(signal: AbortSignal): Promise<z.infer<typeof releaseInfo> | null>;
}

export function managedUpdates(directory: string, version: string): UpdateControl {
  const requestCheck = () => {
    if (!process.connected || !process.send) return false;
    process.send({ type: "check-update" }, () => {});
    return true;
  };
  return {
    async inspect(signal) {
      if (process.env.AGENT_UPDATE_INSPECT !== "1" || !process.connected || !process.send)
        return null;
      signal.throwIfAborted();
      const id = crypto.randomUUID();
      return new Promise((resolve) => {
        const finish = (value: unknown) => {
          process.off("message", receive);
          signal.removeEventListener("abort", abort);
          resolve(releaseInfo.safeParse(value).data ?? null);
        };
        const receive = (msg: { type?: string; id?: string; latest?: unknown }) => {
          if (msg?.type === "update-info" && msg.id === id) finish(msg.latest);
        };
        const abort = () => finish(null);
        process.on("message", receive);
        signal.addEventListener("abort", abort, { once: true });
        process.send!({ type: "inspect-update", id }, (error: Error | null) => {
          if (error) finish(null);
        });
      });
    },
    async status() {
      try {
        const data: unknown = JSON.parse(await readFile(join(directory, "status.json"), "utf8"));
        return { ...updateStatusSchema.parse(data), version };
      } catch {
        return { version, targetVersion: null, checkedAt: null, state: "ready" };
      }
    },
    requestCheck,
    async control(action) {
      if (process.env.AGENT_UPDATE_CONTROLS !== "1") return action === "check" && requestCheck();
      if (!process.connected || !process.send) return false;
      const id = crypto.randomUUID();
      return new Promise<boolean>((resolve) => {
        const finish = (accepted: boolean) => {
          clearTimeout(timeout);
          process.off("message", receive);
          resolve(accepted);
        };
        const receive = (msg: { type?: string; id?: string; accepted?: boolean }) => {
          if (msg?.type === "update-control-result" && msg.id === id) finish(msg.accepted === true);
        };
        const timeout = setTimeout(() => finish(false), 2000);
        process.on("message", receive);
        process.send!({ type: `${action}-update`, id }, (error) => {
          if (error) finish(false);
        });
      });
    },
  };
}
