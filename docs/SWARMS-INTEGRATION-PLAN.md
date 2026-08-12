# Swarms integration plan — multi-agent orchestration for ADE

| | |
|---|---|
| **Product** | Agent Command Center (ADE) — Tauri 2 native desktop app operating fleets of external CLI coding-agent harnesses |
| **Inspires** | [kyegomez/swarms](https://github.com/kyegomez/swarms) — Python multi-agent framework (analysis in [./SWARMS-GAP-ANALYSIS.md](./SWARMS-GAP-ANALYSIS.md)) |
| **Date** | 2026-08-05 |
| **Status** | Plan — no code shipped yet |

ADE already has the hard parts swarms never had to solve: real processes (1 pane = 1 PTY + 1 git worktree + 1 branch), a single typed event channel (`host://agent`), and a human Operator in the loop. What swarms has and ADE lacks is the **coordination layer**: typed task/result envelopes, strategy dispatch, consensus loops, and judgement gates. This plan ports that layer — not the Python, and not the model calls.

Read the companion [SWARMS-GAP-ANALYSIS.md](./SWARMS-GAP-ANALYSIS.md) first: it ranks the 10 adopted features and lists what we explicitly will **not** copy. This doc assumes that ranking and turns it into a build path with file-level seams.

---

## 1. Goals / Non-goals

### Goals

| # | Goal |
|---|------|
| G1 | One typed message protocol for pane-to-pane / coordinator-to-pane work (`swarm_*` envelopes on the existing bus) |
| G2 | Strategy-as-dropdown: pick sequential / concurrent / MoA / voting / council / hierarchical per mission, same panes |
| G3 | Result collection that does not depend on screen-scraping by hand (scrollback ring buffer + real `needs_input` / `tool_fail` detection) |
| G4 | Human Coordinator stays the director — every delegation loop has an approval surface (swarms removed HITL; ADE keeps it) |
| G5 | Swarm state survives app relaunch (`hr-ade-swarms-v1` localStorage + `SESSION.md` in worktrees) |

### Non-goals

| # | Non-goal | Why |
|---|----------|-----|
| N1 | Calling model APIs ourselves | We orchestrate external CLIs (Claude Code, Cursor, Codex, Grok, opencode); the harness owns the LLM. Swarms' in-process `Agent` class is the explicit do-not-copy center of the gap analysis |
| N2 | The OpenTelemetry dependency | We adopt the *span model* (root span per mission, child span per pane turn, correlation IDs) and render it in `SessionTimeline` — no OTel SDK, no collector |
| N3 | Port swarms' memory layer verbatim | ADE memory = the repo filesystem (per-worktree `SESSION.md` + archive), not a vector DB |
| N4 | Rust-side orchestration engine | P0–P2 are frontend-side; Rust stays a dumb PTY/worktree host (see [Open questions](#7-open-questions) for the one exception under discussion) |
| N5 | Anything on the gap analysis do-not-copy list | Reference, don't relitigate |

---

## 2. Design principles → ADE doctrine

| Swarms concept | ADE doctrine mapping |
|---|---|
| `HierarchicalSwarm` director plan → `SwarmSpec{plan, orders}` | The **human Operator + per-pane Coordinator role** is the director. A typed `swarm_order` envelope is the order; nothing executes without an operator-visible preview. HITL is preserved where swarms cut it. |
| Typed JSON coordination payloads (`{handoffs:[…]}`, `SwarmSpec`, judge scores) | **Typed bus envelopes** — swarms' payloads are already bus-shaped JSON; ADE carries them in `HostEvent.meta` (`agent-bridge.ts:87`) instead of stdout text. |
| `telemetry.py` span model | **Honest telemetry** — spans carry `source` provenance exactly like `StatusEvent` (`statusBus.ts:8-15`); a mock/simulated envelope is labeled `source: "mock"`, a state-blind harness never gets fake "done". |
| `MEMORY.md` + `archive/history_<ts>.md` agent memory | **Worktree-native memory** — `SESSION.md` write-through + compact archive lives in the pane's git worktree, diffable, committable, no vector DB. |
| `SwarmRouter` uniform dispatch | Mission = **data**, strategy = **dropdown**. One `SwarmStrategy` enum, one validated constructor, zero per-strategy rewiring of panes. |

---

## 3. Target architecture overview

### 3.1 `SwarmSession` — first-class sibling of `Workspace`

```ts
// src/lib/swarmBus.ts (new)
export type SwarmStrategy =
  | "sequential"
  | "concurrent"
  | "moa"              // MixtureOfAgents: N panes same goal → aggregator pane merges
  | "majority_vote"    // multi-loop consensus + auto consensus pane
  | "council_judge"    // parallel fixed-dimension QA judges → merge-gate stage
  | "hierarchical"     // coordinator consumes/delegates typed orders
  | "flow_dsl";        // AgentRearrange-style "a -> b, c -> d" routing

export type SwarmState =
  | "draft"        // configured, not dispatched (HeavySwarm pre-flight lives here)
  | "running"
  | "voting"
  | "judging"
  | "done"
  | "aborted";

export interface SwarmSession {
  id: string;                    // sw_{ts36}_{rand}  (matches he_/ev_ id style)
  name: string;
  strategy: SwarmStrategy;
  paneIds: string[];             // member panes
  coordinatorPaneId?: string;    // role === "coordinator" pane; hierarchical/orders strategies
  taskId: string;                // correlation root — root span id of the mission
  state: SwarmState;
  createdAt: string;             // ISO
  updatedAt: string;
}
```

`Pane` gains exactly one field (`types.ts:15-37`): `swarmId?: string`. Everything else hangs off the bus. `Workspace.parentId`/`lane` (`types.ts:39-46`, `workspaceTree` at `layout.ts:189`) is the precedent: hierarchy by reference, not nesting.

### 3.2 `src/lib/swarmBus.ts` — module sketch

Module-level registry, mirroring how `agent-bridge.ts` holds its `jobs` Map (`agent-bridge.ts:96`) and how `statusBus.ts` does publish/subscribe with a capped history (`statusBus.ts:42-44`, `MAX = 400`).

```ts
// ── registry (session-only; persisted separately to hr-ade-swarms-v1) ──
const swarms = new Map<string, SwarmSession>();
const SWARM_HISTORY_MAX = 400;

// ── typed envelope — rides HostEvent.meta across the wire ──
export type SwarmEnvelopeKind =
  | "swarm_task"     // coordinator/operator → pane: dispatch a task
  | "swarm_order"    // director → worker: HierarchicalSwarm SwarmSpec order {agent_name, task}
  | "swarm_handoff"  // pane → pane: MultiAgentRouter {reasoning, agent_name, task}
  | "swarm_result"   // pane → bus: harvested result block (vote input, MoA layer output)
  | "swarm_vote"     // pane → bus: majority-vote ballot for round N
  | "swarm_judged";  // judge/consensus pane → bus: scores + verdict + retry/reassign

export interface SwarmEnvelope {
  v: 1;
  kind: SwarmEnvelopeKind;
  swarmId: string;
  taskId: string;              // == SwarmSession.taskId root span
  spanId: string;              // sp_{ts36}_{rand}  — this hop
  parentSpanId?: string;       // otel-style parentage, no otel dep
  from: string;                // paneId | "operator" | "coordinator"
  to?: string;                 // paneId; omitted = all member panes
  payload: Record<string, unknown>;  // kind-specific, camelCase wire fields
  at: string;                  // ISO
}

export function createSwarm(init: …): SwarmSession;
export function publishSwarm(env: SwarmEnvelope): void;   // fan-out + mirror
export function subscribeSwarm(fn: (env: SwarmEnvelope) => void): () => void;
export function getSwarm(id: string): SwarmSession | undefined;
export function listSwarms(): SwarmSession[];
```

`publishSwarm` does two things, always both:

1. **Fan-out** — for `to`-addressed envelopes, call the *single write path* `replyToPane` (`CommandCenter.tsx:518-528`) with the rendered task body, so the PTY write goes through `pty_write` split-submit semantics (`lib.rs:553-597`, `SPLIT_SUBMIT_HARNESSES = ["codex","cursor","commandcode"]` at `lib.rs:22`, 120 ms).
2. **Mirror** — emit a `HostEvent` with the envelope in `meta` (`agent-bridge.ts:87` free-form slot) so it lands on the status bus, the Timeline, and any future Rust-side listener, exactly how `emitHost` fans in today (`agent-bridge.ts:153-217`). `pty_output` keeps its early-return fast path (`agent-bridge.ts:179`) — swarm envelopes are control-plane, never byte-plane.

### 3.3 Where envelopes live on the wire

| Surface | Change |
|---|---|
| `HostEventKind` (`agent-bridge.ts:60-73`) | Add the six `swarm_*` kinds (they are control events, not PTY bytes) |
| `emitHost` status mapping (`agent-bridge.ts:182-214`) | Map `swarm_*` → status-bus kinds: `swarm_task/order/handoff` → `mission`, `swarm_result/vote` → `status`, `swarm_judged` → `merge` |
| Envelope JSON | `HostEvent.meta.envelope = SwarmEnvelope` — no new wire channel, `host://agent` (`lib.rs:158-160`) stays the single channel |

---

## 4. Phased build path

Each phase is independently shippable and independently gateable behind entitlements.

---

### P0 — Foundations

| | |
|---|---|
| **Goal** | Make panes *legible* to a coordinator: persistent transcript, real attention signals, durable swarm records, recipes that actually spawn |
| **Swarms concept adopted** | [Agent memory](https://docs.swarms.world/agents/agent-memory.md) + [persistent memory](https://docs.swarms.world/examples/agents/persistent-memory.md) groundwork — you cannot route results you cannot read. This phase builds the substrate every later strategy consumes |

**Design (files to touch):**

1. **Scrollback ring buffer** *(prerequisite b)* — subscribe to `pty_output` host events, base64-decode, strip ANSI, append to a per-pane plain-text ring (named constant, e.g. `SCROLLBACK_MAX_CHARS = 200_000`). Lives in `agent-bridge.ts` (a `getScrollback(paneId)` export beside `getJobForPane`), fed from the same `host://agent` listener (`agent-bridge.ts:233`) — today those bytes die inside `TerminalView.tsx:67-79` after xterm consumes them. `TerminalView` does not change.
2. **Real `needs_input` / `tool_fail` watcher** *(prerequisite a)* — an FE-side output watcher scanning the ring tail for per-harness patterns (Claude approval prompts, cursor/codex trust or confirmation prompts, non-zero tool error blocks) and calling `emitHost({kind: "needs_input", source: "pty", …})` for real. This retires the mock-only timers in `scheduleMockLifecycle` (`agent-bridge.ts:331-402`) to demo-fleet duty. The pane-status reducer (`CommandCenter.tsx:208-273`) and merge-gate `attention_clear` check (`mergeGate.ts:330-337`) already consume these kinds — no downstream change needed.
3. **`SwarmSession` store + `swarmId` on `Pane`** — `swarmBus.ts` created with registry + persistence to `hr-ade-swarms-v1` (follows the `hr-ade-*-v{N}` convention, e.g. `RECIPE_KEY = "hr-ade-recipes-v1"` at `FeaturePanels.tsx:71`). `Pane.swarmId?: string` added in `types.ts`.
4. **Un-stub `spawnRecipe`** — today a flash toast (`CommandCenter.tsx:545-549`); wire recipe → N `spawnAgent` calls (`agent-bridge.ts:404`) with per-pane `initialPrompt` (auto-dispatch exists at `agent-bridge.ts:505-509`) + `ADE_ROLE` env (`lib.rs:410-412`) + one `SwarmSession` linking them. Coordinator role auto-pin already exists (`PaneGrid.tsx:107-114`, `:443`).
5. **Job/session registry persistence** *(prerequisite c)* — the `jobs` / `paneToJob` maps (`agent-bridge.ts:96-97`) and new swarm registry serialize to localStorage on change and rehydrate on boot with honest `source: "cache"`-style labeling (stale-job entries shown as `former`/`unknown`, never fake-live).

**Acceptance criteria:**

- `npm run typecheck` and `npm run lint` clean.
- `npm run dev` (mock): spawn a 3-pane recipe from the Recipe library → panes appear, one `SwarmSession` row in `hr-ade-swarms-v1`, panes carry `swarmId`.
- Relaunch the dev server → swarm sessions + pane registry rehydrate, labeled as restored.
- `npm run tauri dev` manual: type a prompt that makes Claude ask for tool approval → pane flips to `needs_input` from the *watcher* (source `pty`), not the 4.5 s mock timer; `getScrollback(paneId)` in devtools returns transcript text.
- `node scripts/browser-smoke.mjs` exits 0 (no console errors).

**Risks:**

| Risk | Mitigation |
|---|---|
| Per-harness prompt regexes are brittle | Watcher emits `source: "pty"` with the matched snippet in `message`; unmatched harnesses stay honestly `state_blind` (doctrine: never invent "live") |
| Ring buffer memory across many panes | Cap per pane; buffer is plain text post-ANSI-strip, not raw bytes |
| localStorage versioning drift | New keys only (`hr-ade-swarms-v1`, `hr-ade-jobs-v1`); no migration of existing keys |

---

### P1 — Strategy core

| | |
|---|---|
| **Goal** | SwarmRouter-style uniform dispatch: one strategy enum drives Sequential / Concurrent / MoA over `replyToPane` fan-out; AgentRearrange-style flow DSL with dry-run preview |
| **Swarms concepts adopted** | [SwarmRouter](https://docs.swarms.world/api/swarm-router.md) — one enum + validated constructor over swarm types; [AgentRearrange](https://docs.swarms.world/api/agent-rearrange.md) — `flow = "a -> b, c -> d"` DSL with `.explain()`; [MixtureOfAgents](https://docs.swarms.world/api/mixture-of-agents.md) — N panes same goal + aggregator |

**Design:**

1. **`src/lib/swarmStrategies.ts`** *(new)* — `runSwarm(session, task)` switch over `SwarmStrategy`:
   - `sequential`: dispatch pane *i*, await its `swarm_result` (or watcher-quiet heuristic timeout), dispatch pane *i+1* with prior result appended.
   - `concurrent`: one `swarm_task` per pane, all at once (generalizes `BroadcastComposer`, `FeaturePanels.tsx:698-781`, whose wiring at `CommandCenter.tsx:1110-1119` already loops `replyToPane`).
   - `moa`: same goal to N panes, optional second layer round, then an **aggregator pane** (coordinator or dedicated) receives all `swarm_result`s merged into one synthesis prompt.
2. **`src/lib/flowDsl.ts`** *(new)* — parser for `"pane-a -> pane-b, pane-c -> pane-d"`: emits a validated edge list (pane names resolved against `panes`, unknown names rejected) plus `explain()` → human-readable ordered plan. Execution walks edges as sequential dispatches. **Human token**: the dry-run preview surface requires an explicit operator confirm before the first envelope fires — swarms deleted its HITL API; ADE's is the whole point.
3. **Result harvesting** — prompts instruct harnesses to end with a fenced ` ```ade-result ` JSON block; the scrollback watcher (P0) extracts it and publishes `swarm_result`. Fallback: operator hits "collect" in the drawer and *manually* marks a result from the transcript tail — labeled `source: "operator"`.
4. **Swarm drawer** — new panel registered in all three feature spots: `FeatureId` union (`FeaturePanels.tsx:50-68`), `FEATURE_LAUNCHERS` (`FeaturePanels.tsx:1432-1451`), drawer switch (`CommandCenter.tsx:1087-1205`). Contains: strategy dropdown, flow-DSL input with explain preview, per-swarm envelope log.

**Acceptance criteria:**

- Typecheck/lint clean; browser-smoke passes.
- Mock path simulates full envelope round-trips: demo fleet emits `swarm_task` → `swarm_result` sequences with `source: "mock"` labeled.
- Try it: pick **MoA**, 3 panes, one goal → 3 panes get the task, aggregator pane receives a synthesis prompt containing all three `ade-result` blocks.
- Try it: type `coord -> builder-1, builder-2 -> reviewer` → explain preview lists 3 hops in order; unconfirmed = nothing written to any PTY.
- Sequential strategy on 2 panes: second dispatch body observably contains pane 1's result.

**Risks:**

| Risk | Mitigation |
|---|---|
| `ade-result` fences not honored by every harness TUI | Operator-collect fallback; fence text lives in a named constant prompt fragment |
| DSL name collisions (`builder-1` vs `builder-10`) | Exact match on `Pane.name`, error lists candidates; never fuzzy-match silently |

---

### P2 — Deliberate

| | |
|---|---|
| **Goal** | Consensus and judgement: voting loops, council gate, coordinator-as-director order protocol |
| **Swarms concepts adopted** | [MajorityVoting](https://docs.swarms.world/api/majority-voting.md) — multi-loop consensus; [CouncilAsAJudge](https://docs.swarms.world/api/council-as-judge.md) — fixed-dimension parallel judges; [HierarchicalSwarm](https://docs.swarms.world/api/hierarchical-swarm.md) — `SwarmSpec{plan, orders:[{agent_name, task}]}` + judge retry/reassign; [MultiAgentRouter](https://docs.swarms.world/api/multi-agent-router.md) — `{handoffs:[{reasoning, agent_name, task}]}` |

**Design:**

1. **`majority_vote`** — after N member results land, a **consensus pane** (auto-spawned, role `reviewer`) receives all ballots as `swarm_vote` envelopes; disagreement triggers another round (loop cap as named constant, e.g. `VOTE_MAX_ROUNDS = 3`) with dissent summaries re-dispatched.
2. **`council_judge` as a merge-gate stage** — extends `mergeGate.ts` with new `GateCheckId`s (`GateCheckId` union at `mergeGate.ts:21-33`): before `canMergeDryRun` can pass, a council of judge panes (parallel, fixed dimensions: correctness, security, tests) must publish `swarm_judged` verdicts that the aggregator reduces. Gate stays read-only until the real `merge_lanes` bridge exists (`mergeGate.ts:4` header) — council verdict becomes an additional *check*, not a mutation.
3. **`hierarchical` orders** — coordinator pane consumes a `swarm_task`, returns a `SwarmSpec`-shaped plan (plan + `orders: [{agentName, task}]`) harvested from its scrollback; ADE renders it in the drawer for operator approval, then each order becomes a `swarm_order` envelope to the named pane. Judge scores come back as `swarm_judged`; below-threshold → retry same pane or reassign (the *retry/reassign bookkeeping* from HierarchicalSwarm, implemented as swarm-session state transitions).
4. **`swarm_handoff`** — any pane can emit `{handoffs:[{reasoning, agentName, task}]}` (MultiAgentRouter payload) via an ADE-prefixed prompt convention; the bus resolves `agentName` against pane capability manifests (role + harness + `ownedPaths`), shows the operator the routing decision, then dispatches. Unresolved names bounce to the coordinator pane, never silently dropped.

**Acceptance criteria:**

- Typecheck/lint clean; browser-smoke passes.
- Try it: 3-pane `majority_vote` on a code question → forced divergence produces round 2 with dissent summary visible in the consensus pane's dispatch body; loop stops at cap with an operator-visible "no consensus" status, not a hung state.
- Try it: merge gate with `council_judge` enabled → new check row appears alongside `coord_present`/`coord_single` (`mergeGate.ts:307-328`); a failing judge verdict blocks `canMergeDryRun` with block severity.
- Try it: hierarchical session → coordinator's harvested `orders` render as an approve/edit list; approved orders reach the addressed panes verbatim.
- Handoff to a nonexistent agent name visibly routes to coordinator with the bounce reason.

**Risks:**

| Risk | Mitigation |
|---|---|
| Coordinator-as-agent LLM output isn't valid JSON | Harvest is best-effort with schema validation; malformed → `swarm_judged` with `verdict: "operator_review"` instead of a crash |
| Vote/council loops multiply token spend | Hard round caps; drawer shows loop count; strategy dropdown warns on pane-count × rounds |
| Gate-check union growth breaks existing consumers | New ids appended; `FeaturePanels.tsx` merge UI renders unknown ids generically |

---

### P3 — Polish

| | |
|---|---|
| **Goal** | Observability, memory, scheduling: the mission as a first-class traceable artifact |
| **Swarms concepts adopted** | [Telemetry](https://docs.swarms.world/deployment/telemetry.md) span model (not the OTel dep); [agent memory](https://docs.swarms.world/agents/agent-memory.md) write-through + archive; [HeavySwarm](https://docs.swarms.world/api/heavy-swarm.md) pre-flight decomposition |

**Design:**

1. **Span-model timeline** — `SessionTimeline` renders one group per swarm `taskId` (root span) with child rows per envelope `spanId`; parentage from `parentSpanId`. Pure FE: envelopes already carry the IDs from P1.
2. **Per-pane `SESSION.md`** — on `swarm_result`/turn completion, append a write-through summary to `<worktree>/SESSION.md`; on compaction, rotate the full transcript to `<worktree>/.ade/archive/history_<ts>.md` and re-seed `SESSION.md` with the summary (mirrors swarms' `MEMORY.md` + archive, on the repo filesystem). Resume = next `initialPrompt` includes the `SESSION.md` tail.
3. **HeavySwarm-style pre-flight** — in the new-agent wizard: mission input → coordinator produces typed `{thinking, *Questions}` decomposition (`questionPrompts`, `workerQuestions`) shown for operator approval *before* any pane spawns; roster presets `default / medium / heavy` map to pane counts.
4. **Run-ledger export** — HandoffPack (`buildHandoffMarkdown` at `handoff.ts:40`) gains a swarm section: session, strategy, envelope log, verdicts.
5. **Scheduled re-checks** — cron-style "re-run gate / re-ping idle swarm panes" timer surfaced in the drawer (intervals as named constants; mock-labeled in web preview).

**Acceptance criteria:**

- Typecheck/lint clean; browser-smoke passes.
- Try it: run a 3-envelope MoA mission → Timeline shows the mission group with 3 children in dispatch order.
- Try it: compact a pane → `SESSION.md` is a summary ≤ N lines, archive file exists with full history, next reply body contains the summary re-seed.
- Try it: wizard heavy preset → decomposition artifact appears with approve/edit before spawn; rejecting spawns nothing.
- Handoff export contains the swarm ledger section.

**Risks:**

| Risk | Mitigation |
|---|---|
| `SESSION.md` commits pollute user repos | File is gitignored by convention note in docs; destroy-worktree flow already prompts on dirty trees (`detectDirtyConflicts`, `mergeGate.ts:215-226`) |
| Timeline re-render cost per envelope | status bus already capped at 400 (`statusBus.ts:44`); group spans lazily by `taskId` |

---

## 5. File-touch map

| New/touched file | Change | Phase |
|---|---|---|
| `src/lib/swarmBus.ts` | **New.** `SwarmSession` registry, `SwarmEnvelope` types, publish/subscribe, `hr-ade-swarms-v1` persistence | P0 |
| `src/lib/agent-bridge.ts` | Scrollback ring buffer (`pty_output` tap), output watcher emitting real `needs_input`/`tool_fail`, six `swarm_*` added to `HostEventKind` + `emitHost` status mapping, job persistence rehydrate | P0 |
| `src/components/ade/types.ts` | `Pane.swarmId?: string` | P0 |
| `src/components/ade/CommandCenter.tsx` | Un-stub `spawnRecipe` (:545-549) → real `spawnAgent` fan-out + `createSwarm`; add `"swarm"` drawer switch arm (:1087-1205) | P0 |
| `src/lib/swarmStrategies.ts` | **New.** sequential / concurrent / moa executors over `replyToPane` fan-out; result harvesting from scrollback | P1 |
| `src/lib/flowDsl.ts` | **New.** AgentRearrange-style `"a -> b, c -> d"` parser + `explain()` preview | P1 |
| `src/components/ade/FeaturePanels.tsx` | `FeatureId` + `"swarm"` entry, `FEATURE_LAUNCHERS` row (:50-68, :1432-1451), SwarmDrawer panel (strategy dropdown, DSL input, envelope log) | P1 |
| `src/components/ade/mergeGate.ts` | Council-judge `GateCheckId`s + checks consuming `swarm_judged` verdicts (:21-33, :307-438) | P2 |
| `src/lib/swarmStrategies.ts` | `majority_vote`, `council_judge`, `hierarchical` executors; retry/reassign bookkeeping | P2 |
| `src/components/ade/FeaturePanels.tsx` | `SessionTimeline` span grouping by `taskId` / `parentSpanId` | P3 |
| `src/components/ade/wizard.tsx` | HeavySwarm pre-flight decomposition artifact + roster presets | P3 |
| `src/components/ade/handoff.ts` | Swarm run-ledger section in handoff export (:40) | P3 |
| `src/lib/entitlementsClient.ts` | Optional: `"swarm"` added to `SoftGateFeature` (:10-19) — see Open questions | P1–P3 |
| `src-tauri/src/lib.rs` | **None planned P0–P3.** Candidate later: Rust-side output watcher for reliability when FE is backgrounded (Open question Q2) | — |

---

## 6. Validation plan

No unit-test runner exists in this repo; validation is type/playwright/manual.

| Gate | Command / step | What it proves |
|---|---|---|
| Types | `npm run typecheck` (strict `tsc --noEmit`) | Envelope/session types cohere; no `any` leaks (lint has no-explicit-any off but keep it clean) |
| Lint | `npm run lint` | Unused-vars warn discipline (`^_`), import order |
| Web smoke | `npm run dev` → `node scripts/browser-smoke.mjs` | Page loads, zero console errors; **mock path must simulate full swarm envelope round-trips** (`source: "mock"`) so the drawer/timeline render without Tauri |
| Desktop manual | `npm run tauri dev` + the per-phase **Try it** steps above (to be folded into [LOCAL-HANDOVER.md](./LOCAL-HANDOVER.md)-style manual script on ship) | Real PTY watcher flips attention; fan-out writes land in pane PTYs (split-submit respected); `SESSION.md` files appear in worktrees |
| Regression | Existing manual script in LOCAL-HANDOVER stays green | Broadcast, inbox reply, merge gate unaffected — swarm envelopes are additive kinds on the same bus |

---

## 7. Open questions

| # | Question | Why it matters |
|---|---|---|
| Q1 | **Coordinator-as-agent vs coordinator-as-UI-director split** — for `hierarchical`, does the coordinator *pane* author the `SwarmSpec`, or does the drawer render a plan form the operator fills (pane merely executes) | First is swarms-faithful and less operator toil; second is more HITL-faithful and immune to malformed harvests. Likely: both, with operator-approval always between (P2 design) |
| Q2 | **Does the output watcher need a Rust-side twin?** | FE-side watcher (`agent-bridge.ts`) misses PTY output while the window is backgrounded/throttled; a Rust-side tailer in `spawn_agent`'s reader thread (`lib.rs:480-508`) would emit `needs_input` at the source. Cost: per-harness patterns move into Rust. Decision gate: P0 dogfood |
| Q3 | **Coordinator uniqueness scope** | `coord_present`/`coord_single` checks (`mergeGate.ts:307-328`) operate on whatever pane scope passed in; with multiple swarms per workspace, does "single merge owner" become per-swarm (`coordinatorPaneId`) or stay per-workspace? Likely per-swarm + one workspace-level merge owner |
| Q4 | **Entitlement gating** — new `SoftGateFeature "swarm"` (`entitlementsClient.ts:10-19`) vs reusing `"broadcast"`/`"runbook"` gates via `requestGate` (`CommandCenter.tsx:292-302`) | New feature id is cleaner for pricing; reusing ships faster. Decision gate: P1, when the drawer lands |
| Q5 | **Envelope size ceiling** | MoA aggregation pastes N full results into one prompt; CLI paste limits + split-submit timing (120 ms) may need chunking or file-based handoff (`SESSION.md` as transport) for large payloads |

---

## 8. Reference

**Upstream (swarms):**

- Repo: [kyegomez/swarms](https://github.com/kyegomez/swarms)
- [SwarmRouter](https://docs.swarms.world/api/swarm-router.md) · [architecture notes](https://docs.swarms.world/architectures/swarm-router.md)
- [AgentRearrange](https://docs.swarms.world/api/agent-rearrange.md) · [flow syntax](https://docs.swarms.world/architectures/agent-rearrange.md)
- [HierarchicalSwarm](https://docs.swarms.world/api/hierarchical-swarm.md) · [director-worker pattern](https://docs.swarms.world/architectures/hierarchical-swarm.md)
- [MultiAgentRouter](https://docs.swarms.world/api/multi-agent-router.md)
- [MixtureOfAgents](https://docs.swarms.world/api/mixture-of-agents.md) · [pattern](https://docs.swarms.world/architectures/mixture-of-agents.md)
- [MajorityVoting](https://docs.swarms.world/api/majority-voting.md)
- [CouncilAsAJudge](https://docs.swarms.world/api/council-as-judge.md)
- [HeavySwarm](https://docs.swarms.world/api/heavy-swarm.md) · [decomposition pattern](https://docs.swarms.world/architectures/heavy-swarm.md)
- [GroupChat](https://docs.swarms.world/api/group-chat.md)
- [Agent memory](https://docs.swarms.world/agents/agent-memory.md) · [persistent memory example](https://docs.swarms.world/examples/agents/persistent-memory.md) · [context compression](https://docs.swarms.world/examples/agents/context-compression.md)
- [Telemetry](https://docs.swarms.world/deployment/telemetry.md)

**ADE docs:**

- [SWARMS-GAP-ANALYSIS.md](./SWARMS-GAP-ANALYSIS.md) — companion: feature catalogue, adopt/do-not-copy ranking
- [BUILD-PATH-V2.md](./BUILD-PATH-V2.md) — shipped spawn/worktree/bus/gates foundation this plan builds on
- [ARCHITECTURE-ANALYSES.md](./ARCHITECTURE-ANALYSES.md) — trust-split + capability doctrine
- [RECOMMENDATIONS-CHECKLIST.md](./RECOMMENDATIONS-CHECKLIST.md) — P0–P2 priorities to re-baseline when P0 lands
- [LOCAL-HANDOVER.md](./LOCAL-HANDOVER.md) — manual test script the **Try it** steps merge into
