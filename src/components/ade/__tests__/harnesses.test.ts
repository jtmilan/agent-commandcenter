/**
 * harnesses — registry completeness, resolveHarness by id/alias/cmd,
 * recipe integrity, and the shell-alias divergence.
 *
 * DIVERGENCE NOTE (finding from adversarial review, lane B scope):
 * resolveHarness('shell') → returns the bash descriptor (alias match).
 * resolveHarnessCmd('shell') → falls through to returning the raw string
 * 'shell' (no alias lookup in agent-bridge.ts if-chain).
 * This test pins CURRENT behavior; the fix belongs to lane B.
 */
import { describe, it, expect } from "vitest";
import {
  HARNESS_REGISTRY,
  resolveHarness,
  PRODUCT_RECIPES,
  KEYBOARD_MAP,
  type HarnessId,
} from "../harnesses";
import { resolveHarnessCmd } from "../../../lib/agent-bridge";

describe("HARNESS_REGISTRY completeness", () => {
  const expectedIds: HarnessId[] = [
    "claude-code",
    "cursor",
    "opencode",
    "codex",
    "commandcode",
    "pi",
    "grok",
    "bash",
  ];

  it("contains all expected harness ids", () => {
    const registeredIds = HARNESS_REGISTRY.map((h) => h.id).sort();
    expect(registeredIds).toEqual(expectedIds.slice().sort());
  });

  it("every descriptor has non-empty label, cmd, aliases, and telemetry", () => {
    for (const h of HARNESS_REGISTRY) {
      expect(h.label.length).toBeGreaterThan(0);
      expect(h.cmd.length).toBeGreaterThan(0);
      expect(h.aliases.length).toBeGreaterThan(0);
      expect(["full", "limited", "none"]).toContain(h.telemetry);
    }
  });

  it("every descriptor includes its own id as an alias", () => {
    for (const h of HARNESS_REGISTRY) {
      expect(h.aliases).toContain(h.id);
    }
  });

  it("aliases are unique across the registry (no two harnesses share an alias)", () => {
    const seen = new Map<string, string>();
    for (const h of HARNESS_REGISTRY) {
      for (const alias of h.aliases) {
        const owner = seen.get(alias);
        expect(owner, `alias '${alias}' claimed by both '${owner}' and '${h.id}'`).toBeUndefined();
        seen.set(alias, h.id);
      }
    }
  });
});

describe("resolveHarness", () => {
  it("resolves by exact id", () => {
    expect(resolveHarness("claude-code")?.id).toBe("claude-code");
    expect(resolveHarness("bash")?.id).toBe("bash");
  });

  it("resolves by alias", () => {
    expect(resolveHarness("claude")?.id).toBe("claude-code");
    expect(resolveHarness("shell")?.id).toBe("bash");
    expect(resolveHarness("command-code")?.id).toBe("commandcode");
  });

  it("resolves by cmd", () => {
    expect(resolveHarness("cursor-agent")?.id).toBe("cursor");
  });

  it("is case insensitive", () => {
    expect(resolveHarness("CLAUDE")?.id).toBe("claude-code");
    expect(resolveHarness("Bash")?.id).toBe("bash");
  });

  it("trims whitespace", () => {
    expect(resolveHarness("  claude  ")?.id).toBe("claude-code");
  });

  it("returns undefined for unknown harness", () => {
    expect(resolveHarness("nonexistent")).toBeUndefined();
  });

  it("'shell' alias resolves to bash descriptor", () => {
    const h = resolveHarness("shell");
    expect(h).toBeDefined();
    expect(h!.id).toBe("bash");
    expect(h!.cmd).toBe("bash");
  });
});

describe("resolveHarnessCmd — shell alias contract", () => {
  it("resolveHarnessCmd('bash') returns 'bash'", () => {
    expect(resolveHarnessCmd("bash")).toBe("bash");
  });

  // FIXED CONTRACT (lane B): resolveHarnessCmd must consult aliases so that
  // 'shell' resolves to the bash descriptor's cmd, matching resolveHarness.
  // If lane B has not landed yet, this test fails as expected-pending-lane-B.
  it("resolveHarnessCmd('shell') matches resolveHarness('shell').cmd", () => {
    const descriptor = resolveHarness("shell");
    expect(descriptor?.cmd).toBe("bash");

    const cmd = resolveHarnessCmd("shell");
    expect(cmd).toBe("bash");
  });

  it("resolveHarnessCmd respects override", () => {
    expect(resolveHarnessCmd("claude", "custom-cli")).toBe("custom-cli");
  });

  it("resolveHarnessCmd maps known harnesses", () => {
    expect(resolveHarnessCmd("claude")).toBe("claude");
    expect(resolveHarnessCmd("claude-code")).toBe("claude");
    expect(resolveHarnessCmd("cursor")).toBe("cursor-agent");
    expect(resolveHarnessCmd("codex")).toBe("codex");
    expect(resolveHarnessCmd("opencode")).toBe("opencode");
    expect(resolveHarnessCmd("grok")).toBe("grok");
  });
});

describe("PRODUCT_RECIPES integrity", () => {
  it("every recipe references harnesses that exist in the registry", () => {
    const knownAliases = new Set<string>();
    for (const h of HARNESS_REGISTRY) {
      knownAliases.add(h.id);
      for (const a of h.aliases) knownAliases.add(a);
    }
    for (const recipe of PRODUCT_RECIPES) {
      for (const agent of recipe.agents) {
        expect(
          knownAliases.has(agent.harness),
          `recipe '${recipe.id}' references unknown harness '${agent.harness}'`,
        ).toBe(true);
      }
    }
  });

  it("every recipe has a unique id", () => {
    const ids = PRODUCT_RECIPES.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every recipe has non-empty title and summary", () => {
    for (const r of PRODUCT_RECIPES) {
      expect(r.title.length).toBeGreaterThan(0);
      expect(r.summary.length).toBeGreaterThan(0);
    }
  });
});

describe("KEYBOARD_MAP integrity", () => {
  it("every hint has a valid status", () => {
    for (const h of KEYBOARD_MAP) {
      expect(["exists", "proposed", "mock"]).toContain(h.status);
    }
  });

  it("every hint has non-empty keys and action", () => {
    for (const h of KEYBOARD_MAP) {
      expect(h.keys.length).toBeGreaterThan(0);
      expect(h.action.length).toBeGreaterThan(0);
    }
  });
});
