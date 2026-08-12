# ADE Productionization Plan

**Date:** 2026-08-06 · **Fleet:** 10 polyglot-broker domain reviewers + 1 adversarial verifier (77 findings, 22 BLOCKING pre-verification, 9 additional adversarial findings)
**Full findings archive:** [FLEET-FINDINGS.json](./FLEET-FINDINGS.json) · **Context brief:** `.claude/context/2026-08-06-productionization-fleet.md`

---

## 1. Root cause of "the demo is not loading" — FOUND + FIXED

The owner's uncommitted WIP added `src/components/ade/TerminalView.tsx` with a static
named import of a CommonJS package:

```ts
import { Terminal } from "@xterm/xterm";   // CJS package — no named ESM exports
```

TanStack Start renders via Vite's SSR module-runner, which rejects named exports from
CJS: `Named export 'Terminal' not found`. The import chain
`TerminalView → PaneGrid (static import) → CommandCenter → index route` took down the
entire fleet view. `npm run typecheck` stayed green (types resolve), so the break was
invisible to the type gate.

Two independent failure modes stacked (adversarial verifier caught the split):

1. `TerminalView.tsx` was **untracked in git** — a clean clone fails module resolution at `PaneGrid.tsx:21` before the xterm issue even manifests.
2. The CJS named import crashes SSR at runtime on any machine that has the file.

**Fix applied (2026-08-06):**

- `TerminalView.tsx`: runtime xterm imports moved to dynamic `import()` inside `useEffect` (xterm needs DOM anyway); type-only imports at top; `term.open()` wrapped in try/catch with plain-text banner fallback; `atob` guarded against malformed base64.
- `PaneGrid.tsx`: `TerminalView` now `React.lazy` + `<Suspense>` — xterm never evaluates during SSR.
- `vite.config.ts`: `optimizeDeps.include` for both xterm packages (deterministic pre-bundle).
- `eslint.config.mjs`: ignores `src-tauri/target/**` and `src-tauri/gen/**` (Tauri build artifacts produced 4 false-positive lint errors; lint gate now passes).

**Remaining for this item:** stage `TerminalView.tsx` into git (see §6 gate 1).

---

## 2. Why "everything feels like demo" — the honest inventory

ADE is a Tauri-native product; `npm run dev` is **by design** a mock fleet
(documented in `docs/LOCAL-HANDOVER.md` §8). But the fleet review found real
production gaps beyond the documented mock boundary:

| Area | Today | Production requirement |
|---|---|---|
| Agent spawn | Mock timers in browser; process spawn under Tauri (works but leaks, §3) | PTY host with lifecycle cleanup, concurrency cap, MCP config injection |
| MCP pipeline | Wizard + Control Center + pane snapshots all exist — but `SpawnRequest` has **no MCP fields**; nothing reaches harness config | `mcpServerIds/mcpToolNames/mcpPresetId` on SpawnRequest; per-harness `.mcp.json` at spawn |
| Billing/entitlements | Client-side HMAC verify with a **hardcoded fallback secret**; `canUse` fail-open default; localStorage is the enforcement point | Server-asserted entitlements; client never verifies sig; fail-closed gates |
| Personas | `"admin"` plaintext bearer string in localStorage = admin elevation | Server-derived role from Better Auth session; persona = view concern only |
| Admin console | All actions mutate React state only ("Mock PATCH" toasts) | Real ade-api calls with server-side admin authorization |
| Persistence | PGlite **in-memory** (no `dataDir`); no app tables (only auth schema) | `dataDir` per platform + migrations 0002–0007 for fleet state |
| Settings | Toggles are `useState(true)`, no persistence, never propagate | Persisted settings store consumed by PaneGrid/ClosePaneDialog/TerminalView |
| Wizard Browse | Dead button (no onClick) | Tauri dialog plugin in desktop; honest toast in browser |
| Operator suite | Heat map under-counts contention; Runbook pause has no resume; loadDemo swallows errors | Fixes in §4 lanes |
| Multiplayer | 570-line `p2p.ts` is dead code (nothing imports it; signaling server doesn't exist) | FUTURE — documented, not deleted |

---

## 3. BLOCKING defects (verified set)

Lane findings confirmed by the adversarial verifier. Grouped for implementation:

### A. Boot & build (FIXED except git-staging)
1. CJS named import crashes SSR — fixed.
2. Static import of DOM-only xterm into SSR graph — fixed (lazy boundary).
3. `TerminalView.tsx` untracked in git — **must stage/commit**.
4. ESLint false-positives from Tauri artifacts — fixed (ignores).
5. No `test` script in package.json — Wave 2 lane T.

### B. Rust host (`src-tauri/src/lib.rs`) — lane R
6. **No shutdown hook** — closing the window orphans every spawned PTY child. Add `on_window_event`/`RunEvent::Exit` kill-all + `Drop` on JobStore.
7. **Reaper never cleans the store** — after `child.wait()` the `JobEntry` (killer, writer, master fd) stays in the HashMap forever: unbounded growth + PTY fd leak. Remove entry after wait, drop fds.
8. **Duplicate exit events** — `kill_agent` emits fabricated `exit code=0` while the reaper emits the real code. Remove the emit from `kill_agent`; reaper is the single source of truth.
9. **Path traversal via symlink** — `path_under_root` is string-prefix only. Canonicalize root + path, re-check prefix (worktree create/destroy, spawn cwd).
10. No concurrency limit on PTY spawns — add `MAX_CONCURRENT_JOBS`.

### C. Bridge (`src/lib/agent-bridge.ts`) — lane B
11. `initHostBridge` discards the Tauri `UnlistenFn` — HMR stacks listeners, every host event fires N×. Store unlisten, expose `teardownHostBridge()`, register `import.meta.hot?.dispose`.
12. `SpawnRequest` has no MCP fields — entire MCP pipeline is UI-only (§2).
13. TS-side `killAgent` (Tauri path) never prunes local `jobs`/`paneToJob` maps — stale entries if the Rust exit event is delayed/lost (adversarial-missed finding).

### D. Security (`src/lib/auth/*`, `entitlementsClient.ts`, `personas.ts`, `AdminConsole.tsx`) — lane S
14. **Hardcoded OAuth client secret** in `preview.ts` (CWE-798) — permanently in git history; used as silent fallback when `GROK_AUTH_CLIENT_SECRET` unset, with `authConfigured` staying true. Delete constant, require env, fail closed; rotate the leaked value.
15. **Client-side HMAC verification** with `"dev-only-change-me"` fallback (CWE-798) + localStorage `verified:true` — anyone can forge entitlements and self-upgrade. Remove client verification; server-asserted trust model.
16. **Persona bearers are plaintext roles** (CWE-284/862) — admin = one localStorage edit. Personas become view-only; role from Better Auth session.
17. **`canUse` default returns `{ok:true}`** (CWE-693 fail-open) — fail closed + `never` exhaustiveness check. Also `concurrent_panes`/`merge_gate` return ok regardless of plan limits.
18. **Admin console is a pure mock** — wire real ade-api admin endpoints with server-side authorization; refetch on success.
19. `refreshEntitlementsFromApi` falls back to full Pro demo entitlements on ANY failure incl. 401 — signed-out users get Pro. Fail to free tier on auth errors.

### E. Data layer (`src/lib/db.ts`, `migrations/`) — lane D
20. PGlite constructed with **no `dataDir`** — all auth/app data lost on restart. Resolve per platform: Tauri appDataDir / Node `.data/pglite` / browser OPFS.
21. **No app tables** — only Better Auth identity tables exist. Add migrations 0002–0007 (fleet, agents/timeline, worktrees, missions/handoffs, mcp, inbox/runbooks), all `user_id`-scoped.

### F. UI behaviors — lanes U/M/O
22. Settings toggles never persist/propagate (`SettingsPanel.tsx`).
23. Wizard Browse button dead (`wizard.tsx:378`).
24. ConflictHeatMap overwrites heat per iteration — only the last pane's working-status counts (`NextPathPanels.tsx:459`).

### Adversarial cross-lane additions (not in any single lane's view)
25. **CSP is `null`** in `tauri.conf.json` while agent-produced content renders with full IPC access (spawn_agent, worktree_destroy, pty_write) — XSS in agent output = full system access. Set a strict CSP before signing any build.
26. `beforeBuildCommand: "npm run build"` chains `db:migrate` — every Tauri desktop build applies live Postgres migrations on any dev machine with `DATABASE_URL` set. Split `build:web` (vite only) vs `build:vercel`; point `beforeBuildCommand` at `build:web`.
27. `loadDemo` uses synchronous `window.confirm()` on the webview main thread; `closePane` auto-destroys the workspace object when the last pane closes (WIP-introduced, no confirmation).

---

## 4. Wave 2 — implementation lanes (file-disjoint)

Each lane owns its files exclusively. Cross-lane contracts are pinned below.

| Lane | Scope | Files owned |
|---|---|---|
| **T — test infra** | vitest + @testing-library/react + playwright config; npm scripts `test`, `test:unit`, `test:e2e`, `test:smoke`; split `build:web`/`build:vercel`; fix `startup.sh` cwd assumption | `package.json`, `vitest.config.ts`, `playwright.config.ts`, `tests/**` (new), `scripts/browser-smoke.mjs`, `startup.sh` |
| **L — pure-logic tests** | Unit tests + small fixes for pure modules; statusBus listener isolation fix (try/catch + snapshot iteration) | `src/lib/__tests__/**` (new), `src/components/ade/__tests__/**` (new), `src/lib/statusBus.ts` |
| **B — bridge** | Findings 11, 12, 13 + `shell` alias divergence, initialPrompt timer cancellation, hostListeners try/catch; doc comments | `src/lib/agent-bridge.ts` |
| **R — Rust host** | Findings 6–10, CSP in tauri.conf.json (finding 25), `beforeBuildCommand` → `build:web` (finding 26), doc comments | `src-tauri/**` |
| **S — security** | Findings 14–19; persona becomes view-only; fail-closed gates | `src/lib/auth/preview.ts`, `src/lib/auth/server.ts`, `src/lib/entitlementsClient.ts`, `src/components/ade/personas.ts`, `src/components/ade/AdminConsole.tsx`, `src/components/ade/subscription.ts` |
| **D — data** | Findings 20–21; migrations 0002–0007; migrate.mjs checksum guard | `src/lib/db.ts`, `migrations/**`, `scripts/migrate.mjs` |
| **U — command shell** | allPanes memo, loadDemo try/catch + async confirm dialog, replyToPane status fix, closePane last-pane guard, DND MIME unification, settings consumption | `src/components/ade/CommandCenter.tsx`, `src/components/ade/PaneGrid.tsx`, `src/components/ade/ClosePaneDialog.tsx`, `src/components/ade/PaneMenu.tsx`, `src/components/ade/KeyboardHints.tsx`, `src/components/ade/badges.tsx`, `src/lib/settings.ts` (new) |
| **M — MCP/wizard/settings** | MCP inherit-mode fix, wizard Browse wiring, SettingsPanel → settings store, theme files | `src/components/ade/mcpConfig.ts`, `McpControlCenter.tsx`, `McpPaneInspector.tsx`, `wizard.tsx`, `SettingsPanel.tsx`, `theme*.ts*`, `ThemeDocs.tsx`, `architectureAnalyses.ts` |
| **O — operator suite** | Finding 24, Runbook pause/resume, gate validation, doc comments | `src/components/ade/FeaturePanels.tsx`, `NextPathPanels.tsx`, `mergeGate.ts`, `handoff.ts`, `data.ts`, `hmacExamples.ts` |

**Pinned cross-lane contracts:**

- `src/lib/settings.ts` (lane U creates): `useSettings()` → `{ wrapCode, confirmClose, autoArrange, setWrapCode, setConfirmClose, setAutoArrange }`, persisted at localStorage key `hr-ade-settings-v1`, defaults all `true`. Lane M's SettingsPanel consumes; never writes its own copy.
- `SpawnRequest` additions (lane B): `mcpServerIds?: string[]`, `mcpToolNames?: string[]`, `mcpPresetId?: string`. Lane M passes them from wizard snapshots; lane R reads them in the Tauri spawn path.
- `build:web` = `vite build`; `build` keeps full chain until `beforeBuildCommand` flips (lane T adds script, lane R flips conf — ordered: script first).
- Persona type loses `bearer` (lane S); lanes U/M replace `persona.bearer` uses with `getApiBase()` + session header from `useCurrentUserState`.

---

## 5. Test strategy (vault-derived: `~/Memory/shared/topics/testing-strategy.md`)

Pyramid: unit 70–80% · integration 15–25% · e2e/smoke ≤5%. Mock at edges only; never mock own collaborators; inject time for determinism; hermetic tests.

**Unit (vitest, colocated `__tests__/`):** `layout.ts` (pack/split math), `mergeGate.ts` (dry-run checklist logic), `handoff.ts` (markdown export), `statusBus.ts` (emit/isolation/unsubscribe-during-emit), `harnesses.ts` (registry + cmd resolution incl. `shell` alias), `entitlementsClient.ts` (plan parsing, fail-closed `canUse`), `mcpConfig.ts` (binding resolution incl. inherit mode).

**Integration (vitest + real deps where cheap):** PGlite migrations 0001–0007 apply clean against a fresh in-memory instance + user_id scoping; agent-bridge mock fleet emits full lifecycle event sequence; settings store round-trip.

**E2E smoke (playwright, `tests/e2e/smoke.spec.ts`):** maps LOCAL-HANDOVER §5 — app loads Command Center (not blank, no SSR error banner); theme toggle cycles; persona switcher cycles; demo fleet loads + Timeline fills; pane close confirm cancels + confirms; settings persist across reload. 5–7 coarse checks, not a regression suite.

**Gates:** typecheck + lint + unit on every push; e2e smoke after build. Flaky = P1, quarantine don't retry-into-green.

---

## 6. Sequence & verification gates

1. **Gate 0 (done):** boot fix — typecheck green, SSR error gone.
2. **Gate 1:** `git add src/components/ade/TerminalView.tsx` (owner's call to commit with the WIP stack — not committed without explicit ask).
3. **Gate 2:** lanes T + L land (runner exists before anyone writes behavior tests).
4. **Gate 3:** lanes B, R, S, D, U, M, O in parallel (file-disjoint).
5. **Gate 4:** full verification — `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`, dev-server smoke (page loads, demo fleet, no SSR error), `cargo check` in src-tauri.
6. **Gate 5:** update LOCAL-HANDOVER sign-off checklist + README known-limitations table.

**Explicitly out of scope (FUTURE, documented not deleted):** live Stripe wiring (needs ade-api + keys), ade-api server-side admin/entitlement endpoints (separate repo), `multiplayer/p2p.ts` (dead code — needs signaling server design), Windows/Linux builds, cloud offload + cost telemetry (market white space per `ade-competitive-landscape.md`).
