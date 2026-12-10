import {
  clampUsedPercent,
  type ProviderRateLimits,
} from "../../providers/model/rateLimits";
import type { HarnessId } from "../../sessions/model/session";

export const CLAUDE_SLOW_DOWN_REMAINING_PERCENT = 20;
export const CLAUDE_STOP_REMAINING_PERCENT = 10;

export type ClaudeUsageOperation = "start" | "send";

/** Return a user-readable rejection, or null when the operation is allowed. */
export function claudeUsageBlock(
  harness: HarnessId,
  operation: ClaudeUsageOperation,
  limits: ProviderRateLimits | null | undefined,
  now = Date.now(),
): string | null {
  if (harness !== "claude") return null;
  const window = limits?.status === "ok" ? limits.session : null;
  if (!window) return null;
  const remaining =
    window.resetsAt != null && window.resetsAt <= now
      ? 100
      : 100 - clampUsedPercent(window.usedPercent);
  const percent = Number.isInteger(remaining)
    ? String(remaining)
    : remaining.toFixed(1);

  if (remaining <= CLAUDE_STOP_REMAINING_PERCENT) {
    return `Claude usage at ${percent}% remaining: stop, Claude starts and sends blocked`;
  }
  if (
    operation === "start" &&
    remaining <= CLAUDE_SLOW_DOWN_REMAINING_PERCENT
  ) {
    return `Claude usage at ${percent}% remaining: slow-down, new sessions blocked`;
  }
  return null;
}
