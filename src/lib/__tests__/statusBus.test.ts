/**
 * statusBus — emit contract, listener isolation, unsubscribe-during-emit.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  subscribeStatus,
  publishStatus,
  getStatusHistory,
  clearStatusHistory,
  honestTelemetry,
  type StatusEvent,
} from "../statusBus";

function seedEvent(overrides: Partial<StatusEvent> = {}): Omit<StatusEvent, "id" | "at"> {
  return {
    kind: "status",
    message: "ok",
    source: "mock",
    ...overrides,
  };
}

describe("statusBus", () => {
  beforeEach(() => {
    clearStatusHistory();
  });

  it("delivers published events to every subscribed listener", () => {
    const a = vi.fn();
    const b = vi.fn();
    const unsubA = subscribeStatus(a);
    const unsubB = subscribeStatus(b);

    publishStatus(seedEvent({ message: "hello" }));

    expect(a).toHaveBeenCalledOnce();
    expect(b).toHaveBeenCalledOnce();
    expect(a.mock.calls[0]![0].message).toBe("hello");
    expect(b.mock.calls[0]![0].message).toBe("hello");

    unsubA();
    unsubB();
  });

  it("unsubscribed listeners stop receiving events", () => {
    const fn = vi.fn();
    const unsub = subscribeStatus(fn);
    publishStatus(seedEvent());
    expect(fn).toHaveBeenCalledOnce();

    unsub();
    publishStatus(seedEvent());
    expect(fn).toHaveBeenCalledOnce();
  });

  it("a throwing listener does not blind remaining listeners", () => {
    const bad = vi.fn(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    const u1 = subscribeStatus(bad);
    const u2 = subscribeStatus(good);

    expect(() => publishStatus(seedEvent({ message: "survive" }))).not.toThrow();
    expect(bad).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledOnce();
    expect(good.mock.calls[0]![0].message).toBe("survive");

    u1();
    u2();
  });

  it("unsubscribe-during-emit does not skip or duplicate deliveries", () => {
    const calls: string[] = [];
    let unsubB: (() => void) | null = null;

    const a = vi.fn(() => {
      calls.push("a");
      // a unsubscribes b mid-flight — b should still fire for this event
      // because publish iterates a snapshot.
      unsubB?.();
    });
    const b = vi.fn(() => {
      calls.push("b");
    });

    const unsubA = subscribeStatus(a);
    unsubB = subscribeStatus(b);

    publishStatus(seedEvent());

    expect(calls).toEqual(["a", "b"]);

    // Next publish: b should no longer fire.
    publishStatus(seedEvent());
    expect(calls).toEqual(["a", "b", "a"]);

    unsubA();
  });

  it("subscribe-during-emit does not deliver to the new listener for the current event", () => {
    const late = vi.fn();
    const early = vi.fn(() => {
      subscribeStatus(late);
    });
    const unsubEarly = subscribeStatus(early);

    publishStatus(seedEvent());
    expect(early).toHaveBeenCalledOnce();
    expect(late).not.toHaveBeenCalled();

    publishStatus(seedEvent());
    expect(late).toHaveBeenCalledOnce();

    unsubEarly();
  });

  it("publishStatus assigns id and at when omitted", () => {
    const ev = publishStatus(seedEvent());
    expect(ev.id).toMatch(/^ev_/);
    expect(typeof ev.at).toBe("string");
  });

  it("publishStatus respects caller-supplied id and at", () => {
    const ev = publishStatus({
      ...seedEvent(),
      id: "custom-id",
      at: "2026-01-01T00:00:00.000Z",
    });
    expect(ev.id).toBe("custom-id");
    expect(ev.at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("getStatusHistory returns newest-first, bounded by limit", () => {
    for (let i = 0; i < 5; i++) publishStatus(seedEvent({ message: `m${i}` }));
    const h = getStatusHistory(3);
    expect(h).toHaveLength(3);
    expect(h[0]!.message).toBe("m4");
    expect(h[2]!.message).toBe("m2");
  });

  it("history is bounded at MAX=400", () => {
    for (let i = 0; i < 500; i++) publishStatus(seedEvent());
    expect(getStatusHistory(1000).length).toBeLessThanOrEqual(400);
  });

  it("clearStatusHistory empties the buffer", () => {
    publishStatus(seedEvent());
    clearStatusHistory();
    expect(getStatusHistory()).toEqual([]);
  });
});

describe("honestTelemetry", () => {
  it("returns state_blind for none or undefined capability", () => {
    expect(honestTelemetry("none")).toBe("state_blind");
    expect(honestTelemetry(undefined)).toBe("state_blind");
  });

  it("returns state_blind for limited capability", () => {
    expect(honestTelemetry("limited")).toBe("state_blind");
  });

  it("returns live for full capability with fresh data", () => {
    expect(honestTelemetry("full")).toBe("live");
    expect(honestTelemetry("full", { ageMs: 10_000 })).toBe("live");
  });

  it("returns stale for full capability with old data (>60s)", () => {
    expect(honestTelemetry("full", { ageMs: 60_001 })).toBe("stale");
  });

  it("treats exactly 60s as live (boundary)", () => {
    expect(honestTelemetry("full", { ageMs: 60_000 })).toBe("live");
  });
});
