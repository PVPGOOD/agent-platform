import { z } from "zod";

export const supervisedWorkerMilestoneSchema = z.object({
  at: z.string(),
  summary: z.string(),
  urgency: z.enum(["info", "interrupt"]),
});

export const supervisedWorkerViewSchema = z.object({
  workerId: z.string(),
  conversationKey: z.string(),
  runId: z.string(),
  tier: z.enum(["fast", "heavy"]),
  mode: z.enum(["sync", "async", "verify_silent"]),
  status: z.enum(["queued", "running", "paused", "done", "failed", "cancelled", "interrupted"]),
  task: z.string(),
  toolGroups: z.array(z.string()),
  skills: z.array(z.string()),
  milestones: z.array(supervisedWorkerMilestoneSchema),
  error: z.string().nullable().optional(),
  startedAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().nullable().optional(),
});

export const subagentControlActionSchema = z.object({
  action: z.enum(["pause", "resume", "finalize", "cancel", "steer"]),
  message: z.string().trim().min(1).max(1500).optional(),
});

export const subagentControlResultSchema = z.object({
  status: z.string(),
  workerId: z.string().optional(),
  detail: z.string().optional(),
});

export type SupervisedWorkerView = z.infer<typeof supervisedWorkerViewSchema>;
export type SubagentControlActionInput = z.infer<typeof subagentControlActionSchema>;
export type SubagentControlResult = z.infer<typeof subagentControlResultSchema>;
