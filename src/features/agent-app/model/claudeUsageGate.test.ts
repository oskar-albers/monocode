import { describe, expect, it } from "vitest";
import {
  idleRateLimits,
  type ProviderRateLimits,
} from "../../providers/model/rateLimits";
import { claudeUsageBlock } from "./claudeUsageGate";

function usage(remaining: number, status: ProviderRateLimits["status"] = "ok") {
  return {
    ...idleRateLimits("claude"),
    status,
    session: {
      usedPercent: 100 - remaining,
      windowMinutes: 300,
      resetsAt: null,
    },
  } satisfies ProviderRateLimits;
}

describe("Claude app usage gate", () => {
  it("allows new sessions and sends above 20% remaining", () => {
    expect(claudeUsageBlock("claude", "start", usage(20.1))).toBeNull();
    expect(claudeUsageBlock("claude", "send", usage(20.1))).toBeNull();
  });

  it("blocks new sessions at 20% through above 10%, while allowing sends", () => {
    expect(claudeUsageBlock("claude", "start", usage(20))).toBe(
      "Claude usage at 20% remaining: slow-down, new sessions blocked",
    );
    expect(claudeUsageBlock("claude", "start", usage(10.1))).toContain(
      "slow-down",
    );
    expect(claudeUsageBlock("claude", "send", usage(20))).toBeNull();
    expect(claudeUsageBlock("claude", "send", usage(10.1))).toBeNull();
  });

  it("blocks both starts and sends at 10% remaining or less", () => {
    expect(claudeUsageBlock("claude", "start", usage(10))).toContain("stop");
    expect(claudeUsageBlock("claude", "send", usage(10))).toContain("stop");
    expect(claudeUsageBlock("claude", "start", usage(0))).toContain(
      "0% remaining",
    );
    expect(claudeUsageBlock("claude", "send", usage(0))).toContain(
      "0% remaining",
    );
  });

  it("allows other harnesses and unknown usage", () => {
    expect(claudeUsageBlock("claude", "start", null)).toBeNull();
    expect(
      claudeUsageBlock("claude", "send", usage(0, "unavailable")),
    ).toBeNull();
    expect(claudeUsageBlock("claude", "start", usage(0, "error"))).toBeNull();
    expect(claudeUsageBlock("codex", "start", usage(0))).toBeNull();
  });

  it("treats a reset 5h window as fully available", () => {
    expect(
      claudeUsageBlock(
        "claude",
        "start",
        {
          ...usage(0),
          session: { ...usage(0).session!, resetsAt: 1 },
        },
        2,
      ),
    ).toBeNull();
  });
});
