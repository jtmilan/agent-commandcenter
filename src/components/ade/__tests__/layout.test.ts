/**
 * layout — packWorkspace/split math, resolvePins, surface cost, edge cases.
 */
import { describe, it, expect } from "vitest";
import {
  resolvePins,
  packWorkspace,
  promoteFromStack,
  workspaceTree,
  layoutMathBlurb,
  FOCUS_CAP,
  type LayoutSlot,
} from "../layout";
import type { Pane, Workspace } from "../types";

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
    ...overrides,
  };
}

describe("resolvePins", () => {
  it("returns empty array when given empty panes", () => {
    expect(resolvePins([])).toEqual([]);
  });

  it("returns explicit pins when present", () => {
    const panes = [
      mkPane("a"),
      mkPane("b", { pinned: true }),
      mkPane("c", { pinned: true }),
    ];
    const pins = resolvePins(panes);
    expect(pins.map((p) => p.id)).toEqual(["b", "c"]);
  });

  it("auto-pins coordinator when no explicit pins exist", () => {
    const panes = [mkPane("a"), mkPane("coord", { role: "coordinator" }), mkPane("b")];
    const pins = resolvePins(panes);
    expect(pins.map((p) => p.id)).toEqual(["coord"]);
  });

  it("caps auto-pinned coordinators at half the fleet", () => {
    const panes = [
      mkPane("c1", { role: "coordinator" }),
      mkPane("c2", { role: "coordinator" }),
      mkPane("c3", { role: "coordinator" }),
      mkPane("b1"),
    ];
    const pins = resolvePins(panes);
    // floor(4/2) = 2
    expect(pins).toHaveLength(2);
  });

  it("falls back to first pane when no coordinators or explicit pins", () => {
    const panes = [mkPane("x"), mkPane("y")];
    const pins = resolvePins(panes);
    expect(pins.map((p) => p.id)).toEqual(["x"]);
  });
});

describe("packWorkspace", () => {
  it("returns empty layout for zero panes", () => {
    const layout = packWorkspace([], [], null);
    expect(layout.pins).toEqual([]);
    expect(layout.focus).toEqual([]);
    expect(layout.stack).toEqual([]);
    expect(layout.surfaceCost).toBe(0);
    expect(layout.summary).toBe("empty");
    expect(layout.workspaceId).toBe("");
  });

  it("single pane is pinned (auto-primary fallback) with zero focus/stack", () => {
    const panes = [mkPane("only")];
    const layout = packWorkspace(panes, [], null);
    expect(layout.pins).toHaveLength(1);
    expect(layout.focus).toHaveLength(0);
    expect(layout.stack).toHaveLength(0);
    expect(layout.surfaceCost).toBe(1);
  });

  it("pins explicit + coordinator, fills focus up to cap, stacks the rest", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      ...Array.from({ length: 12 }, (_, i) => mkPane(`b${i}`)),
    ];
    const layout = packWorkspace(panes, [], null, 4);
    // coord auto-pinned
    expect(layout.pins).toHaveLength(1);
    expect(layout.pins[0]!.pane.id).toBe("coord");
    // focus capped at 4
    expect(layout.focus).toHaveLength(4);
    // remaining 8 stacked
    expect(layout.stack).toHaveLength(8);
    // cost = 1 pin + 4 focus + 1 stack strip
    expect(layout.surfaceCost).toBe(6);
  });

  it("respects manual order among non-pinned panes", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      mkPane("a"),
      mkPane("b"),
      mkPane("c"),
    ];
    const layout = packWorkspace(panes, ["c", "b", "a"], null, 2);
    // Focus order should have c, b first (both score 0 — same score preserves order).
    const focusIds = layout.focus.map((s) => s.pane.id);
    expect(focusIds[0]).toBe("c");
    expect(focusIds[1]).toBe("b");
    expect(layout.stack.map((s) => s.pane.id)).toEqual(["a"]);
  });

  it("attention panes sort ahead of idle panes in focus", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      mkPane("idle1"),
      mkPane("idle2"),
      mkPane("needs", { status: "needs_input" }),
    ];
    const layout = packWorkspace(panes, [], null, 2);
    const focusIds = layout.focus.map((s) => s.pane.id);
    expect(focusIds[0]).toBe("needs");
  });

  it("selected pane scores ahead of idle panes", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      mkPane("a"),
      mkPane("b"),
      mkPane("c"),
    ];
    const layout = packWorkspace(panes, [], "b", 2);
    const focusIds = layout.focus.map((s) => s.pane.id);
    expect(focusIds).toContain("b");
  });

  it("surface cost is sub-linear vs flat grid", () => {
    const panes = [mkPane("coord", { role: "coordinator" }), ...Array.from({ length: 20 }, (_, i) => mkPane(`b${i}`))];
    const layout = packWorkspace(panes, [], null);
    expect(layout.surfaceCost).toBeLessThan(panes.length);
  });

  it("ignores order entries for panes not in the fleet", () => {
    const panes = [mkPane("a"), mkPane("b")];
    const layout = packWorkspace(panes, ["ghost", "a"], null);
    const allIds = [...layout.pins, ...layout.focus, ...layout.stack].map((s) => s.pane.id);
    expect(allIds).not.toContain("ghost");
    expect(allIds).toContain("a");
    expect(allIds).toContain("b");
  });

  it("default FOCUS_CAP is used when not overridden", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      ...Array.from({ length: FOCUS_CAP + 3 }, (_, i) => mkPane(`b${i}`)),
    ];
    const layout = packWorkspace(panes, [], null);
    expect(layout.focus).toHaveLength(FOCUS_CAP);
    expect(layout.stack).toHaveLength(3);
  });
});

describe("promoteFromStack", () => {
  it("returns a new order with the promoted pane first among non-pins", () => {
    const panes = [
      mkPane("coord", { role: "coordinator" }),
      mkPane("a"),
      mkPane("b"),
      mkPane("c"),
    ];
    const layout = packWorkspace(panes, [], null, 1);
    // b or c is in the stack
    const stacked = layout.stack[0]?.pane.id;
    if (!stacked) return; // guard
    const order = promoteFromStack(layout, stacked, 1);
    // coord should still be first (pin), then the promoted pane
    expect(order[0]).toBe("coord");
    expect(order[1]).toBe(stacked);
  });
});

describe("workspaceTree", () => {
  it("groups roots first, children nested", () => {
    const workspaces: Workspace[] = [
      { id: "root", name: "Root", path: "/root", harnesses: [] },
      { id: "child1", name: "Child 1", path: "/root/c1", harnesses: [], parentId: "root" },
      { id: "child2", name: "Child 2", path: "/root/c2", harnesses: [], parentId: "root" },
    ];
    const tree = workspaceTree(workspaces);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.root.id).toBe("root");
    expect(tree[0]!.children).toHaveLength(2);
  });

  it("treats orphan sub-workspaces (parent missing) as roots", () => {
    const workspaces: Workspace[] = [
      { id: "orphan", name: "Orphan", path: "/orphan", harnesses: [], parentId: "ghost" },
    ];
    const tree = workspaceTree(workspaces);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.root.id).toBe("orphan");
  });

  it("returns empty array for empty input", () => {
    expect(workspaceTree([])).toEqual([]);
  });
});

describe("layoutMathBlurb", () => {
  it("reports no panes for n=0", () => {
    expect(layoutMathBlurb(0, 0)).toContain("No panes");
  });

  it("reports savings for non-trivial fleets", () => {
    const blurb = layoutMathBlurb(20, 6);
    expect(blurb).toContain("20");
    expect(blurb).toContain("6");
    expect(blurb).toContain("saves 14");
  });
});
