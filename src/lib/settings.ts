/**
 * Persisted application settings for ADE.
 *
 * Contract (pinned — lane M's SettingsPanel consumes this exact shape):
 *   useSettings() → {
 *     wrapCode, confirmClose, autoArrange,
 *     setWrapCode, setConfirmClose, setAutoArrange
 *   }
 *
 * Storage:
 *   - localStorage key `hr-ade-settings-v1`
 *   - All booleans default to `true`
 *   - SSR-safe: guards `window` / `localStorage` behind typeof checks
 *   - Cross-component sync via zustand subscribe — every hook caller sees
 *     the same store instance, so a toggle in SettingsPanel immediately
 *     reflects in PaneGrid / ClosePaneDialog / CommandCenter.
 */

import { useSyncExternalStore } from "react";

/** Persisted shape on disk. Add new keys here (defaults merged in load()). */
type SettingsState = {
  wrapCode: boolean;
  confirmClose: boolean;
  autoArrange: boolean;
};

type SettingsActions = {
  setWrapCode: (v: boolean) => void;
  setConfirmClose: (v: boolean) => void;
  setAutoArrange: (v: boolean) => void;
};

const STORAGE_KEY = "hr-ade-settings-v1";

const DEFAULTS: SettingsState = {
  wrapCode: true,
  confirmClose: true,
  autoArrange: true,
};

/** SSR guard — returns null when window is unavailable (SSR / test). */
function readStorage(): SettingsState {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return { ...DEFAULTS };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<SettingsState>;
    return { ...DEFAULTS, ...parsed };
  } catch {
    return { ...DEFAULTS };
  }
}

function writeStorage(state: SettingsState): void {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // quota exceeded or private mode — swallow silently
  }
}

// --- Minimal store (no zustand dependency needed for 3 booleans) ---
// Uses useSyncExternalStore for React 18+ concurrent-safe sync.
// Listeners are notified on every state change so all consumers re-render.

let state: SettingsState = readStorage();
const listeners = new Set<() => void>();

function getState(): SettingsState {
  return state;
}

function setState(patch: Partial<SettingsState>): void {
  state = { ...state, ...patch };
  writeStorage(state);
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Must return a stable reference. Spreading a new object every call trips
// React 19's "getServerSnapshot should be cached" infinite-loop guard.
function getServerSnapshot(): SettingsState {
  return DEFAULTS;
}

/**
 * React hook — returns current settings plus setters.
 * All callers share the same store; a toggle in SettingsPanel immediately
 * updates PaneGrid, ClosePaneDialog, and CommandCenter.
 */
export function useSettings(): SettingsState & SettingsActions {
  const s = useSyncExternalStore(subscribe, getState, getServerSnapshot);
  return {
    ...s,
    setWrapCode: (v: boolean) => setState({ wrapCode: v }),
    setConfirmClose: (v: boolean) => setState({ confirmClose: v }),
    setAutoArrange: (v: boolean) => setState({ autoArrange: v }),
  };
}

// Also export a non-hook accessor for one-off reads outside components
// (e.g. agent-bridge or test fixtures).
export function getSettings(): SettingsState {
  return { ...state };
}

/** Cross-tab sync: re-read from localStorage when another tab writes. */
if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => {
    if (ev.key === STORAGE_KEY) {
      state = readStorage();
      listeners.forEach((l) => l());
    }
  });
}
