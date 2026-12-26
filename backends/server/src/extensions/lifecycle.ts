import type { ExtensionPackState } from "@agent-platform/api-contracts";

/**
 * Consolidated lifecycle state machine for extension packs (skills / mcp).
 * Every transition across check, download, verify, apply, health check, and rollback
 * passes through this table so states remain predictable and auditable.
 */
export const EXTENSION_TRANSITIONS: Readonly<
  Record<ExtensionPackState, readonly ExtensionPackState[]>
> = {
  idle: ["checking", "health_checking", "rolled_back", "failed"],
  checking: ["idle", "update_available", "ready_to_apply", "failed"],
  update_available: ["checking", "downloading", "health_checking", "rolled_back", "failed"],
  downloading: ["verifying", "failed"],
  verifying: ["ready_to_apply", "failed"],
  ready_to_apply: [
    "checking",
    "downloading",
    "applying",
    "health_checking",
    "rolled_back",
    "failed",
  ],
  applying: ["health_checking", "failed"],
  health_checking: ["healthy", "failed"],
  healthy: [
    "checking",
    "update_available",
    "ready_to_apply",
    "health_checking",
    "rolled_back",
    "failed",
  ],
  rolled_back: ["checking", "health_checking", "update_available", "ready_to_apply", "failed"],
  failed: ["checking", "downloading", "applying", "health_checking", "rolled_back", "idle"],
};

export function canTransition(from: ExtensionPackState, to: ExtensionPackState): boolean {
  if (from === to) return true;
  return EXTENSION_TRANSITIONS[from]?.includes(to) ?? false;
}

export function nextLifecycleState<T extends { state: ExtensionPackState }>(
  current: T,
  to: ExtensionPackState,
  patch: Partial<T> = {},
): T {
  if (!canTransition(current.state, to)) {
    throw new Error(`Invalid extension lifecycle transition: ${current.state} -> ${to}`);
  }
  return { ...current, ...patch, state: to };
}

export const EXTENSION_STAGE_LABELS: Readonly<Record<string, string>> = {
  checking: "检查更新",
  downloading: "下载扩展包",
  verifying: "验签与完整性校验",
  applying: "替换并热重载",
  health_checking: "健康检查",
  rollback: "回滚",
};
