import type { ModelEvent } from "../contracts.js";

export interface ConnectionOptions {
  id: string;
  apiKey: string;
  baseUrl?: string;
}
export const start = (): ModelEvent => ({
  type: "start",
  requestId: crypto.randomUUID(),
  at: Date.now(),
});
export const parseArguments = (value: string): unknown => JSON.parse(value || "{}");
