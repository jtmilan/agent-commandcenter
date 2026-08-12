/**
 * ADE appearance layer: dark · light · system
 *
 * - Preference persisted at `localStorage["hr-ade-theme"]` via {@link storeTheme}.
 * - Resolution: `"system"` delegates to `prefers-color-scheme`; explicit values
 *   override the OS signal.
 * - {@link applyTheme} toggles `html.dark` / `html.light`, sets `data-theme`
 *   (preference) and `data-resolved-theme` (effective value), and applies
 *   `color-scheme` for native scrollbars / form controls.
 * - {@link THEME_INIT_SCRIPT} is a FOUC-safe inline snippet for the document
 *   `<head>` — runs synchronously before first paint so the correct class is
 *   present on initial render.
 *
 * Consumers: `useTheme` hook in {@link ThemeToggle.tsx}, SettingsPanel appearance
 * section, ThemeDocs panel.
 */

export type ThemePreference = "dark" | "light" | "system";
export type ResolvedTheme = "dark" | "light";

export const THEME_STORAGE_KEY = "hr-ade-theme";

export function getStoredTheme(): ThemePreference {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    if (v === "dark" || v === "light" || v === "system") return v;
  } catch {
    /* ignore */
  }
  return "system";
}

export function storeTheme(pref: ThemePreference) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref);
  } catch {
    /* ignore */
  }
}

export function systemPrefersDark(): boolean {
  if (typeof window === "undefined") return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(pref: ThemePreference): ResolvedTheme {
  if (pref === "system") return systemPrefersDark() ? "dark" : "light";
  return pref;
}

/** Apply classes + color-scheme on documentElement */
export function applyTheme(pref: ThemePreference) {
  if (typeof document === "undefined") return resolveTheme(pref);
  const resolved = resolveTheme(pref);
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");
  root.dataset.theme = pref;
  root.dataset.resolvedTheme = resolved;
  root.style.colorScheme = resolved;
  return resolved;
}

/** Inline script for FOUC-free first paint (paste into root <head>) */
export const THEME_INIT_SCRIPT = `(function(){try{var k=${JSON.stringify(THEME_STORAGE_KEY)};var t=localStorage.getItem(k)||"system";if(t!=="dark"&&t!=="light"&&t!=="system")t="system";var d=t==="dark"||(t==="system"&&window.matchMedia("(prefers-color-scheme: dark)").matches);var r=document.documentElement;r.classList.toggle("dark",d);r.classList.toggle("light",!d);r.dataset.theme=t;r.dataset.resolvedTheme=d?"dark":"light";r.style.colorScheme=d?"dark":"light";}catch(e){}})();`;
