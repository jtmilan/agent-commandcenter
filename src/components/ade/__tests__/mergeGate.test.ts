/**
 * mergeGate — dry-run checklist outcomes, conflict detection, path overlap math.
 */
import { describe, it, expect } from "vitest";
import {
  evaluateMergeGate,
  detectPathConflicts,
  detectBranchConflicts,
  detectRoleConflicts,
  detectAttentionConflicts,
  detectDirtyConflicts,
  detectTelemetryNotes,
  collectConflicts,
  pathsOverlap,
  resolveSingleCoordinator,
  type MergeGateReport,
} from "../mergeGate";
import type { Pane } from "../types";

function mkPane(id: string, overrides: Partial<Pane> = {}): Pane {
  return {
    id,
    workspaceId: "ws1",
    name: id,
    harness: "claude-code",
    role: "builder",
    status: "idle",
    branch: `branch-${id}`,
    worktree: `wt-${id}`,
    telemetry: "live",
    gitClean: true,
    mcpServerIds: ["mcp-fs", "mcp-git"],
    mcpToolNames: ["read_file", "write_file", "git_status", "git_diff"],
    ...overrides,
  };
}

function coordPane(id = "coord"): Pane {
  return mkPane(id, {
    role: "coordinator",
    branch: "main",
    worktree: "wt-coord",
    mcpToolNames: ["read_file", "git_status", "git_diff"],
  });
}

describe("pathsOverlap", () => {
  it("exact match", () => {
    expect(pathsOverlap("src/foo", "src/foo")).toBe(true);
  });

  it("parent/child prefix", () => {
    expect(pathsOverlap("src/**", "src/foo")).toBe(true);
    expect(pathsOverlap("src/foo", "src/**")).toBe(true);
  });

  it("disjoint paths", () => {
    expect(pathsOverlap("src/foo", "lib/bar")).toBe(false);
  });

  it("trailing slash normalization", () => {
    expect(pathsOverlap("src/foo/", "src/foo")).toBe(true);
  });

  it("case insensitive", () => {
    expect(pathsOverlap("Src/Foo", "src/foo")).toBe(true);
  });
});

describe("detectPathConflicts", () => {
  it("no conflicts when paths are disjoint", () => {
    const panes = [
      mkPane("a", { ownedPaths: ["src/ui/**"] }),
      mkPane("b", { ownedPaths: ["src/api/**"] }),
    ];
    expect(detectPathConflicts(panes)).toEqual([]);
  });

  it("detects overlapping owned paths", () => {
    const panes = [
      mkPane("a", { ownedPaths: ["src/**"] }),
      mkPane("b", { ownedPaths: ["src/ui/**"] }),
    ];
    const conflicts = detectPathConflicts(panes);
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts[0]!.kind).toBe("path");
  });

  it("no self-conflict when a single pane owns a path", () => {
    const panes = [mkPane("a", { ownedPaths: ["src/**"] })];
    expect(detectPathConflicts(panes)).toEqual([]);
  });
});

describe("detectBranchConflicts", () => {
  it("no conflict when branches are unique", () => {
    const panes = [mkPane("a", { branch: "lane-a" }), mkPane("b", { branch: "lane-b" })];
    expect(detectBranchConflicts(panes)).toEqual([]);
  });

  it("detects shared branch among builders", () => {
    const panes = [mkPane("a", { branch: "shared" }), mkPane("b", { branch: "shared" })];
    const conflicts = detectBranchConflicts(panes);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.branch).toBe("shared");
  });

  it("coordinators are excluded from branch collision checks", () => {
    const panes = [
      coordPane(),
      mkPane("a", { branch: "main" }),
    ];
    // coord has branch=main and builder has branch=main but coord is excluded
    // so only one non-coord builder remains → no collision
    expect(detectBranchConflicts(panes)).toEqual([]);
  });
});

describe("detectRoleConflicts", () => {
  it("missing coordinator", () => {
    const panes = [mkPane("a"), mkPane("b")];
    const conflicts = detectRoleConflicts(panes);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.issue).toBe("missing_coordinator");
  });

  it("multiple coordinators", () => {
    const panes = [coordPane("c1"), coordPane("c2"), mkPane("b")];
    const conflicts = detectRoleConflicts(panes);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.issue).toBe("multiple_coordinators");
  });

  it("single coordinator is clean", () => {
    const panes = [coordPane(), mkPane("b")];
    expect(detectRoleConflicts(panes)).toEqual([]);
  });

  it("empty fleet produces no conflict", () => {
    expect(detectRoleConflicts([])).toEqual([]);
  });
});

describe("detectAttentionConflicts", () => {
  it("flags needs_input, blocked, error statuses", () => {
    const panes = [
      mkPane("a", { status: "needs_input" }),
      mkPane("b", { status: "blocked" }),
      mkPane("c", { status: "error" }),
      mkPane("d", { status: "idle" }),
    ];
    const conflicts = detectAttentionConflicts(panes);
    expect(conflicts).toHaveLength(3);
  });

  it("flags panes with lastToolFailure", () => {
    const panes = [mkPane("a", { lastToolFailure: "tool X failed" })];
    const conflicts = detectAttentionConflicts(panes);
    expect(conflicts).toHaveLength(1);
  });
});

describe("detectDirtyConflicts", () => {
  it("flags panes with gitClean=false", () => {
    const panes = [mkPane("a", { gitClean: false }), mkPane("b", { gitClean: true })];
    const conflicts = detectDirtyConflicts(panes);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.paneId).toBe("a");
  });
});

describe("detectTelemetryNotes", () => {
  it("flags state_blind and no_data telemetry", () => {
    const panes = [
      mkPane("a", { telemetry: "state_blind" }),
      mkPane("b", { telemetry: "no_data" }),
      mkPane("c", { telemetry: "live" }),
    ];
    const notes = detectTelemetryNotes(panes);
    expect(notes).toHaveLength(2);
  });
});

describe("evaluateMergeGate — dry-run outcomes", () => {
  it("PASS for a clean coord + builders fleet", () => {
    const panes = [
      coordPane(),
      mkPane("b1", { branch: "lane-1" }),
      mkPane("b2", { branch: "lane-2" }),
    ];
    const report = evaluateMergeGate(panes);
    expect(report.canMergeDryRun).toBe(true);
    expect(report.dryRunSummary).toContain("PASS");
    expect(report.mergePlan.length).toBeGreaterThan(0);
  });

  it("BLOCKED when coordinator is missing", () => {
    const panes = [mkPane("a"), mkPane("b")];
    const report = evaluateMergeGate(panes);
    expect(report.canMergeDryRun).toBe(false);
    expect(report.dryRunSummary).toContain("BLOCKED");
    const blockedChecks = report.checks.filter((c) => c.severity === "block" && !c.ok);
    expect(blockedChecks.some((c) => c.id === "coord_present")).toBe(true);
  });

  it("BLOCKED when attention queue is not clear", () => {
    const panes = [coordPane(), mkPane("b1", { status: "needs_input" })];
    const report = evaluateMergeGate(panes);
    expect(report.canMergeDryRun).toBe(false);
    const blockedChecks = report.checks.filter((c) => c.severity === "block" && !c.ok);
    expect(blockedChecks.some((c) => c.id === "attention_clear")).toBe(true);
  });

  it("BLOCKED when worktrees are dirty", () => {
    const panes = [coordPane(), mkPane("b1", { gitClean: false })];
    const report = evaluateMergeGate(panes);
    expect(report.canMergeDryRun).toBe(false);
    const blockedChecks = report.checks.filter((c) => c.severity === "block" && !c.ok);
    expect(blockedChecks.some((c) => c.id === "worktrees_clean")).toBe(true);
  });

  it("BLOCKED on multiple coordinators", () => {
    const panes = [coordPane("c1"), coordPane("c2"), mkPane("b1")];
    const report = evaluateMergeGate(panes);
    expect(report.canMergeDryRun).toBe(false);
    const blockedChecks = report.checks.filter((c) => c.severity === "block" && !c.ok);
    expect(blockedChecks.some((c) => c.id === "coord_single")).toBe(true);
  });

  it("warns (not blocks) on branch collisions", () => {
    const panes = [
      coordPane(),
      mkPane("b1", { branch: "same" }),
      mkPane("b2", { branch: "same" }),
    ];
    const report = evaluateMergeGate(panes);
    const branchCheck = report.checks.find((c) => c.id === "branch_collisions");
    expect(branchCheck?.severity).toBe("warn");
    expect(branchCheck?.ok).toBe(false);
    // Branch collision is warn-level, not block — gate may still pass
    // depending on other checks.
  });

  it("reports all 12 check ids", () => {
    const panes = [coordPane(), mkPane("b1")];
    const report = evaluateMergeGate(panes);
    expect(report.checks.length).toBe(12);
  });

  it("generatedAt is a valid ISO string", () => {
    const report = evaluateMergeGate([coordPane()]);
    expect(new Date(report.generatedAt).toISOString()).toBe(report.generatedAt);
  });

  it("mergePlan starts with coord base when coordinator present", () => {
    const panes = [coordPane(), mkPane("b1", { branch: "feat" })];
    const report = evaluateMergeGate(panes);
    expect(report.mergePlan[0]).toContain("coord");
  });

  it("mergePlan notes missing coordinator when absent", () => {
    const panes = [mkPane("a")];
    const report = evaluateMergeGate(panes);
    expect(report.mergePlan[0]).toContain("No coordinator");
  });
});

describe("resolveSingleCoordinator", () => {
  it("demotes extra coordinators to builder", () => {
    const panes = [coordPane("c1"), coordPane("c2"), mkPane("b")];
    const resolved = resolveSingleCoordinator(panes, "c1");
    expect(resolved.find((p) => p.id === "c1")!.role).toBe("coordinator");
    expect(resolved.find((p) => p.id === "c2")!.role).toBe("builder");
  });
});
