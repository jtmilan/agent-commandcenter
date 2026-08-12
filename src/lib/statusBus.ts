/**
 * Honest status bus — pane events with source provenance.
 *
 * Contract
 * --------
 * Event kinds: spawn | status | tool_fail | needs_input | merge | worktree |
 *   credit | mission | conflict | runbook | system.
 *
 * Producers (who publishes):
 *   - agent-bridge (spawn, status, tool_fail, needs_input from PTY/hooks)
 *   - mergeGate / handoff (merge, conflict)
 *   - entitlementsClient (credit, system)
 *   - operator UI (runbook, mission, system)
 *
 * Consumers (who subscribes):
 *   - CommandCenter timeline / toast pipeline
 *   - Monitoring tab live feed
 *   - Debug / audit log sinks
 *
 * Guarantees:
 *   - Listeners are invoked in subscription order.
 *   - Each listener call is wrapped in try/catch so one throwing subscriber
 *     never aborts the fan-out for the remaining listeners.
 *   - publishStatus iterates a snapshot of the listener set, so a subscriber
 *     that unsubscribes (or re-subscribes) during emit does not affect the
 *     current dispatch.
 *   - History is bounded (MAX = 400); oldest entries are dropped.
 *
 * Never invent "live" for state_blind harnesses.
 */

import type { PaneStatus, TelemetryState } from "../components/ade/types";

export type StatusSource =
  | "hooks"
  | "pty"
  | "git"
  | "cli"
  | "state_blind"
  | "mock"
  | "operator";

export interface StatusEvent {
  id: string;
  at: string;
  paneId?: string;
  workspaceId?: string;
  kind:
    | "spawn"
    | "status"
    | "tool_fail"
    | "needs_input"
    | "merge"
    | "worktree"
    | "credit"
    | "mission"
    | "conflict"
    | "runbook"
    | "system";
  message: string;
  source: StatusSource;
  status?: PaneStatus;
  telemetry?: TelemetryState;
}

type Listener = (ev: StatusEvent) => void;

const listeners = new Set<Listener>();
const history: StatusEvent[] = [];
const MAX = 400;

/**
 * Register a listener. Returns an unsubscribe function.
 * Safe to call during an in-flight publish — the current dispatch uses a
 * snapshot taken before iteration began.
 */
export function subscribeStatus(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/**
 * Publish an event to every subscribed listener.
 * One throwing listener must not blind the rest: each invocation is guarded
 * and the listener set is snapshotted before iteration.
 */
export function publishStatus(
  partial: Omit<StatusEvent, "id" | "at"> & { id?: string; at?: string },
): StatusEvent {
  const ev: StatusEvent = {
    id: partial.id ?? `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: partial.at ?? new Date().toISOString(),
    paneId: partial.paneId,
    workspaceId: partial.workspaceId,
    kind: partial.kind,
    message: partial.message,
    source: partial.source,
    status: partial.status,
    telemetry: partial.telemetry,
  };
  history.unshift(ev);
  if (history.length > MAX) history.length = MAX;
  const snapshot = Array.from(listeners);
  for (const fn of snapshot) {
    try {
      fn(ev);
    } catch {
      /* Swallow — one bad subscriber must not abort the fan-out. */
    }
  }
  return ev;
}

export function getStatusHistory(limit = 100): StatusEvent[] {
  return history.slice(0, limit);
}

export function clearStatusHistory() {
  history.length = 0;
}

/** Map harness telemetry capability → honest TelemetryState */
export function honestTelemetry(
  capability: "full" | "limited" | "none" | undefined,
  opts?: { ageMs?: number },
): TelemetryState {
  if (capability === "none" || capability === undefined) return "state_blind";
  if (capability === "limited") return "state_blind";
  const age = opts?.ageMs ?? 0;
  if (age > 60_000) return "stale";
  return "live";
}
