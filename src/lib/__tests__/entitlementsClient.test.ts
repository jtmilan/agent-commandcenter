/**
 * entitlementsClient — plan parsing, spend/grant math, and the fail-closed
 * canUse contract we WANT.
 *
 * Finding 17 is closed: unknown features fail closed. Default demo
 * entitlements are free-tier (not Pro).
 */
import { describe, it, expect } from "vitest";
import {
  canUse,
  demoEntitlements,
  getBearer,
  spendHandoffCredit,
  grantWelcomeCredits,
  entitlementsLabel,
  type LocalEntitlements,
} from "../entitlementsClient";

function freeEntitlements(overrides: Partial<LocalEntitlements> = {}): LocalEntitlements {
  return { ...demoEntitlements("free"), ...overrides };
}

function proEntitlements(overrides: Partial<LocalEntitlements> = {}): LocalEntitlements {
  return { ...demoEntitlements("pro"), ...overrides };
}

function teamEntitlements(overrides: Partial<LocalEntitlements> = {}): LocalEntitlements {
  return { ...demoEntitlements("team"), ...overrides };
}

describe("demoEntitlements", () => {
  it("produces a valid structure for each plan tier", () => {
    for (const plan of ["free", "pro", "team"] as const) {
      const e = demoEntitlements(plan);
      expect(e.planId).toBe(plan);
      expect(e.source).toBe("demo");
      expect(e.verified).toBe(false);
      expect(e.features.length).toBeGreaterThan(0);
      expect(e.limits.concurrentPanes).toBeGreaterThan(0);
    }
  });

  it("team plan includes org features", () => {
    const e = demoEntitlements("team");
    expect(e.features).toContain("feature.org_mcp");
    expect(e.features).toContain("feature.shared_inbox");
  });
});

describe("canUse — desired fail-closed contract", () => {
  it("mcp_export blocked on free, allowed on pro", () => {
    expect(canUse(freeEntitlements(), "mcp_export").ok).toBe(false);
    expect(canUse(proEntitlements(), "mcp_export").ok).toBe(true);
  });

  it("broadcast blocked on free without feature flag, allowed on pro", () => {
    const free = freeEntitlements({
      features: demoEntitlements("free").features.filter((f) => f !== "feature.broadcast"),
    });
    expect(canUse(free, "broadcast").ok).toBe(false);
    expect(canUse(proEntitlements(), "broadcast").ok).toBe(true);
  });

  it("org_mcp_policy blocked on non-team", () => {
    expect(canUse(proEntitlements(), "org_mcp_policy").ok).toBe(false);
    expect(canUse(teamEntitlements(), "org_mcp_policy").ok).toBe(true);
  });

  it("shared_inbox blocked on non-team", () => {
    expect(canUse(proEntitlements(), "shared_inbox").ok).toBe(false);
    expect(canUse(teamEntitlements(), "shared_inbox").ok).toBe(true);
  });

  it("handoff blocked when no credits", () => {
    const e = proEntitlements({ credits: { tokenBalance: 0, handoffBalance: 0 } });
    const result = canUse(e, "handoff");
    expect(result.ok).toBe(false);
    expect(result.upgrade).toBe("pro");
  });

  it("handoff allowed when credits available", () => {
    expect(canUse(proEntitlements(), "handoff").ok).toBe(true);
  });

  it("unknown feature is not-ok (fail-closed)", () => {
    const result = canUse(proEntitlements(), "totally_made_up_feature" as never);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/unknown/i);
  });

  it("demoEntitlements() without a plan is free, not pro", () => {
    const e = demoEntitlements();
    expect(e.planId).toBe("free");
    expect(canUse(e, "mcp_export").ok).toBe(false);
  });

  it("getBearer never invents a default persona role token", () => {
    expect(getBearer()).not.toBe("operator");
    expect(getBearer()).not.toBe("admin");
    expect(getBearer()).not.toBe("viewer");
  });
});

describe("spendHandoffCredit", () => {
  it("decrements handoff balance by 1 (default)", () => {
    const e = proEntitlements({ credits: { tokenBalance: 100, handoffBalance: 5 } });
    const next = spendHandoffCredit(e);
    expect(next.credits.handoffBalance).toBe(4);
  });

  it("decrements by n when specified", () => {
    const e = proEntitlements({ credits: { tokenBalance: 100, handoffBalance: 5 } });
    const next = spendHandoffCredit(e, 3);
    expect(next.credits.handoffBalance).toBe(2);
  });

  it("clamps at zero (no negative balance)", () => {
    const e = proEntitlements({ credits: { tokenBalance: 100, handoffBalance: 1 } });
    const next = spendHandoffCredit(e, 10);
    expect(next.credits.handoffBalance).toBe(0);
  });

  it("returns a new object (does not mutate input)", () => {
    const e = proEntitlements({ credits: { tokenBalance: 100, handoffBalance: 5 } });
    const next = spendHandoffCredit(e);
    expect(next).not.toBe(e);
    expect(e.credits.handoffBalance).toBe(5);
  });
});

describe("grantWelcomeCredits", () => {
  it("adds 50k tokens and 5 handoffs", () => {
    const e = freeEntitlements({ credits: { tokenBalance: 0, handoffBalance: 0 } });
    const next = grantWelcomeCredits(e);
    expect(next.credits.tokenBalance).toBe(50_000);
    expect(next.credits.handoffBalance).toBe(5);
  });
});

describe("entitlementsLabel", () => {
  it("shows plan id + verified check when verified", () => {
    const e = proEntitlements({ verified: true });
    expect(entitlementsLabel(e)).toBe("pro ✓");
  });

  it("shows 'demo' when source is demo", () => {
    const e = proEntitlements({ source: "demo", verified: false });
    expect(entitlementsLabel(e)).toBe("pro demo");
  });

  it("shows '~' for other unverified sources", () => {
    const e = proEntitlements({ source: "cache", verified: false });
    expect(entitlementsLabel(e)).toBe("pro ~");
  });
});
