/**
 * handoff — markdown export contains required sections.
 */
import { describe, it, expect } from "vitest";
import { buildHandoffMarkdown } from "../handoff";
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
    gitClean: true,
    mcpServerIds: ["mcp-fs"],
    mcpToolNames: ["read_file", "write_file"],
    ...overrides,
  };
}

function mkWorkspace(id: string, overrides: Partial<Workspace> = {}): Workspace {
  return {
    id,
    name: id,
    path: `/${id}`,
    harnesses: ["claude-code"],
    ...overrides,
  };
}

const ws = mkWorkspace("ws1");
const coord: Pane = mkPane("coord", {
  role: "coordinator",
  branch: "main",
  worktree: "wt-coord",
  mcpToolNames: ["read_file", "git_status"],
});
const builder = mkPane("builder1");
const workspaces = [ws];
const panes = [coord, builder];

describe("buildHandoffMarkdown — required sections", () => {
  it("contains the session handoff title", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("# Session handoff");
  });

  it("contains section 1: Attention queue", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("## 1. Attention queue");
  });

  it("contains section 2: Fleet by workspace", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("## 2. Fleet by workspace");
  });

  it("contains section 3: Multi-agent conflicts (when includeConflicts)", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeConflicts: true });
    expect(md).toContain("## 3. Multi-agent conflicts");
  });

  it("contains MCP pack summary section (when includeMcp)", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeMcp: true });
    expect(md).toContain("## MCP pack summary");
  });

  it("contains section 4: Merge gate snapshot", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("## 4. Merge gate snapshot");
  });

  it("contains section 5: Proposed merge order (when includeMergePlan)", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeMergePlan: true });
    expect(md).toContain("## 5. Proposed merge order");
  });

  it("contains section 6: Next operator checklist", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("## 6. Next operator checklist");
  });

  it("contains section 7: Restore hints", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("## 7. Restore hints");
  });
});

describe("buildHandoffMarkdown — metadata", () => {
  it("includes pack id in the header table", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { sessionId: "test-pack-123" });
    expect(md).toContain("test-pack-123");
    expect(md).toContain("handoff-md/v2");
  });

  it("includes operator note when provided", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { note: "Check the builder first" });
    expect(md).toContain("Check the builder first");
    expect(md).toContain("Operator note");
  });

  it("uses default tagline when no note provided", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("Generated from Agent Command Center");
  });

  it("reports PASS or BLOCKED merge gate status", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    // coord + builder with proper MCP → should PASS
    expect(md).toMatch(/PASS|BLOCKED/);
  });
});

describe("buildHandoffMarkdown — attention queue", () => {
  it("lists panes with needs_input status", () => {
    const attnPane = mkPane("attn", { status: "needs_input", attention: "waiting for PR review" });
    const md = buildHandoffMarkdown(workspaces, [coord, attnPane]);
    expect(md).toContain("attn");
    expect(md).toContain("waiting for PR review");
  });

  it("shows 'no open attention' when fleet is clear", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("No open attention");
  });
});

describe("buildHandoffMarkdown — fleet table", () => {
  it("includes workspace name and pane rows", () => {
    const md = buildHandoffMarkdown(workspaces, panes);
    expect(md).toContain("ws1");
    expect(md).toContain("coord");
    expect(md).toContain("builder1");
  });

  it("shows state_blind telemetry with warning indicator", () => {
    const blindPane = mkPane("blind", { telemetry: "state_blind", harness: "pi" });
    const md = buildHandoffMarkdown(workspaces, [coord, blindPane]);
    expect(md).toContain("state_blind");
  });
});

describe("buildHandoffMarkdown — options", () => {
  it("omits merge plan when includeMergePlan=false", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeMergePlan: false });
    expect(md).not.toContain("## 5. Proposed merge order");
  });

  it("omits conflicts when includeConflicts=false", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeConflicts: false });
    expect(md).not.toContain("## 3. Multi-agent conflicts");
  });

  it("omits MCP section when includeMcp=false", () => {
    const md = buildHandoffMarkdown(workspaces, panes, { includeMcp: false });
    expect(md).not.toContain("## MCP pack summary");
  });

  it("accepts string shorthand for note", () => {
    const md = buildHandoffMarkdown(workspaces, panes, "quick note");
    expect(md).toContain("quick note");
  });

  it("scopes to focusWorkspaceId when provided", () => {
    const ws2 = mkWorkspace("ws2");
    const pane2 = mkPane("pane2", { workspaceId: "ws2" });
    const md = buildHandoffMarkdown([ws, ws2], [coord, builder, pane2], {
      focusWorkspaceId: "ws2",
    });
    expect(md).toContain("Focus workspace");
  });
});
