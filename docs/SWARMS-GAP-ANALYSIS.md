# Swarms gap analysis

| Product | Agent Command Center (ADE) |
|---------|-----------------------------|
| Related | [kyegomez/swarms](https://github.com/kyegomez/swarms) — Python multi-agent framework (Apache-2.0, v14, beta) + [docs.swarms.world](https://docs.swarms.world/) |
| Date | 2026-08-05 |
| Status | Analysis / planning — no code shipped |
| Companion plan | [./SWARMS-INTEGRATION-PLAN.md](./SWARMS-INTEGRATION-PLAN.md) |

Honesty labels: every ADE claim below carries a `file:line` citation verified in-repo today. Items labeled **[mocked]** are behavior that exists only in the web preview's `scheduleMockLifecycle` (`src/lib/agent-bridge.ts:331-399`) — the real Rust PTY path does not produce them. Items labeled **[inferred]** are judgment calls, not observed behavior.

---

## 1. Overview

**Swarms** is an in-process Python framework: an `Agent` is an LLM call (via LiteLLM) + tools + memory living in one interpreter, and multi-agent coordination is Python objects handed around directly. **ADE** is a Tauri 2 desktop app whose "agents" are *external* CLI harness processes (Claude Code, Cursor, Codex, Grok, opencode) spawned into PTYs — one PTY + one git worktree + one branch per pane (`spawnAgent`, `src/lib/agent-bridge.ts:404`; `spawn_agent`, `src-tauri/src/lib.rs:323`). The key conceptual difference: swarms coordinates by *sharing in-process objects*; ADE can only coordinate by *exchanging typed messages* over its PTY channel (`ptyWrite`, `src/lib/agent-bridge.ts`; single Tauri event channel `host://agent`, `lib.rs:159`). This is less limiting than it appears — every swarms coordination payload (director orders, handoff records, floor-control bids, judge reports, question sets) is already a typed JSON message, and messages are exactly what can cross an ADE bus/PTY boundary. The gap analysis below is therefore not "port swarms," but "which swarms message shapes and control patterns are worth re-expressing over ADE's PTY fabric."

| Dimension | swarms (in-process) | ADE today (external processes) |
|-----------|---------------------|-------------------------------|
| Agent unit | Python `Agent` (LLM + tools) | CLI harness in PTY (`lib.rs:323`) |
| Coordination medium | Shared Python objects | Typed JSON over PTY + `host://agent` |
| Control authority | Framework picks next agent | Operator only — UI → `ptyWrite` (`CommandCenter.tsx:518-519`) |
| Supervisor tree | Real director/worker graph | Flat role labels (`types.ts:13`) |
| Message history | Conversation engine + MEMORY.md | None — `pty_output` dies in xterm (`TerminalView.tsx:74-78`) |

---

## 2. Feature gap matrix

Severity: **Blocker** = substrate other features need · **Large** = no equivalent, depended-on · **Medium** = partial analog · **Small** = niche · **None** = covered.
Transferability: how cleanly the *pattern/payload* maps onto ADE's PTY/bus channel. **Do-not-copy** rows are rejected in §5.
† = named future work in ADE itself.

### 2.1 Routing & dispatch

| Swarms feature | Category | ADE state today (evidence) | Severity | Transferability |
|----------------|----------|---------------------------|----------|-----------------|
| SwarmRouter (~15-type enum dispatcher) | routing | No strategy picker; operator chooses target panes manually; wizard fixes roster at creation (`wizard.tsx`; spawn loop `CommandCenter.tsx:1274-1287`) | Large | **High** — enum becomes a recipe/runbook dimension |
| MultiAgentRouter `{handoffs:[{reasoning, agent_name, task}]}` | routing / delegation | No agent-to-agent messaging at all; coordinator pane has no handle on worker PTYs (`CommandCenter.tsx:84,518-519`) | Large | **High** — handoff JSON is transport-agnostic |
| AgentRouter (embedding match) | routing | None | Small | **Do-not-copy** (§5) |
| SkillOrchestra (skill-vs-cost routing) | routing / cost | None; static harness capability notes only (`harnesses.ts`) | Small | Low — needs real cost meters first |
| RoundRobinSwarm | routing | Closest: broadcast role filter (`FeaturePanels.tsx:710-737`); no ordered rotation | Small | **High** — trivial over target list |
| ForestSwarm (tree clustering + embedding routing) | routing | None | Small | **Do-not-copy** (§5) |
| SwarmMatcher | routing | None | None | **Do-not-copy** — deleted upstream (§5) |

### 2.2 Topologies & workflows

| Swarms feature | Category | ADE state today (evidence) | Severity | Transferability |
|----------------|----------|---------------------------|----------|-----------------|
| HierarchicalSwarm (`SwarmSpec{plan, orders[]}` → workers → judge 0-10) | topology / delegation | Roles are flat labels (`types.ts:13`); "Coordinator" = auto-pin (`PaneGrid.tsx:107-114`), merge-gate checks (`mergeGate.ts:309-328`), one env var (`ADE_ROLE`, `lib.rs:411`) — no order channel | **Blocker** | **High** — orders = typed JSON → `ptyWrite` |
| SequentialWorkflow | topology | RunbookRunner: static operator-paced stepper, no payload passing between steps (`NextPathPanels.tsx:330-368`) | Medium | **High** — add step outputs to runbook |
| ConcurrentWorkflow | topology | Batch roster spawn exists (`CommandCenter.tsx:1241-1289`); no result fan-in | Medium | **High** — needs scrollback (P0) |
| AgentRearrange (DSL `"a -> b, c -> d"` + `.explain()`; HITL removed upstream) | routing DSL | None | Medium | **High** — DSL compiles to a bus routing table |
| GraphWorkflow (DAG) | topology | None | Medium | Med — DAG runner on bus events |
| SwarmRearrange (swarm-of-swarms) | topology | None — workspaces could host sub-swarms | Medium | Med — defer; see §5 note |
| BatchedGridWorkflow | topology | None | Small | Med |
| PlannerWorkerSwarm (claim-based task pool) | task pool | None; no delegation ledger anywhere | Medium | Med — task-pool drawer on bus |
| HeavySwarm (question-decomposition → specialists → synthesis) | decomposition | None | Medium | **High** — decomposer = pre-flight prompt to coordinator |
| AdvisorSwarm | topology | None | Small | Med |
| MixtureOfAgents (N experts × L layers + aggregator) | consensus | None; **no reply aggregation** — responses live only in each pane's xterm (`TerminalView.tsx:74-78`) | Large | **High** — broadcast + fan-in panel |
| SelfMoASeq | consensus | None | Small | Med |

### 2.3 Evaluation & consensus

| Swarms feature | Category | ADE state today (evidence) | Severity | Transferability |
|----------------|----------|---------------------------|----------|-----------------|
| CouncilAsAJudge (6 quality-dimension judges + aggregator) | eval | Merge gate ≈ *rule-based* council: 12 checks, dry-run only (`mergeGate.ts:307-438`); no LLM judge role | Medium | **High** — add judge panes as a gate stage |
| MajorityVoting (multi-loop + auto consensus agent) | eval | None | Medium | **High** — needs scrollback + fan-in (P0) |
| LLMCouncil (peer review + chairman) | eval | None | Medium | Med |
| DebateWithJudge | eval / debate | None | Small | Med |
| PlannerGeneratorEvaluator | eval | None | Small | Med |
| SpreadSheetSwarm (CSV run ledger) | ledger / eval | None; no run-ledger export | Small | **High** — CSV/JSON export of `statusBus` history |
| BrainstormingSession / PeerReviewProcess rituals | ritual | None | Small | Med — as runbook templates (other rituals: §5) |

### 2.4 Communication & infrastructure

| Swarms feature | Category | ADE state today (evidence) | Severity | Transferability |
|----------------|----------|---------------------------|----------|-----------------|
| GroupChat (floor-control bids, threshold, `interactive=True` human) | comms | None; broadcast is one-shot with zero reply aggregation (`CommandCenter.tsx:1113-1115`, composer `FeaturePanels.tsx:698-781`) | Large | Med — bid protocol maps to bus; forced tool-call mechanic does not |
| AOP (agents as MCP services + queues) | deployment | None | Small | **Do-not-copy** (§5) |
| Comms backends (DuckDB/Pulsar/Redis/SQLite) | infra | Single Tauri channel `host://agent` (`lib.rs:159`) + in-memory `statusBus` | Medium | Med — SQLite option only, for session persistence |
| SubagentRegistry (named sub-process registry w/ status) | registry | Job registry exists (jobs Map + pane→job, kill-on-respawn `agent-bridge.ts:409-419`); no *named* registry with status API | Small | Med — extend jobs store |
| CronJob | scheduling | None | Small | **High** — Tauri-side timer → broadcast/spawn |
| CLI + YAML/MD team recipes | config | `RecipeLibrary` exists but localStorage-only and spawn is a **stub** (`FeaturePanels.tsx:90-118`; `CommandCenter.tsx:545-549`) | Medium | **High** — file-backed recipe format |
| SkillsManager / SKILL.md capability files | config | None; roles carry MCP policy only (`mergeGate.ts:393-426`) | Small | Med — per-pane capability files into worktree |

### 2.5 Memory, persistence & telemetry (cross-cutting)

| Swarms feature | Category | ADE state today (evidence) | Severity | Transferability |
|----------------|----------|---------------------------|----------|-----------------|
| Conversation history engine (roles/timestamps/search/compact/export) | memory | **No scrollback retention**: `pty_output` decoded → `term.write` → dropped (`TerminalView.tsx:74-78`; xterm's 2000-line visual buffer at `TerminalView.tsx:40` is not app-readable); `statusBus` history capped at 400 (`statusBus.ts:44`) | **Blocker** | **High** — per-pane ring buffer is the substrate for all fan-in |
| Per-agent MEMORY.md write-through + ContextCompressor (archive/re-seed) | memory | None | Large | **High** — per-pane `SESSION.md` layout in worktree |
| Autosave artifacts (config.json + state.json + metadata.json per run) | persistence | **No job/session persistence**: jobs live in in-memory Maps (`agent-bridge.ts`); only recipes/presets/MCP/missions persist via localStorage (`FeaturePanels.tsx:90-118`; `mcpConfig.ts:249-275`; `NextPathPanels.tsx:782-801`) | **Blocker** | **High** — run-dir convention per session |
| OpenTelemetry nested spans (mission=root, agent turns=children) | telemetry | `statusBus` is typed pub/sub with provenance (`statusBus.ts:8-38`) but flat — no span tree; `needs_input`/`tool_fail` are **[mocked]** only (`agent-bridge.ts:331-399`); Rust host never emits them (emit sites: `lib.rs:334, 353, 493, 519, 534, 638`; they only appear in the doc comment at `lib.rs:5`) | **Blocker** | **High** — copy the span shape, not the OTel dependency (§5) |
| MCP auto-discovery | tooling | MCP config + presets + merge-gate policy checks exist (`mcpConfig.ts`; `mergeGate.ts:393-426`) | Small | Med |
| Rich terminal dashboards | UI | **Covered**: grid, role/status pills, telemetry chips, honesty labels (`PaneGrid.tsx`, `badges.tsx`; `mergeGate.ts:428-437`) | None | n/a — ADE already exceeds |
| Structured outputs (guidance only, no validation) | messaging | n/a — no in-process LLM to coerce | None | **Do-not-copy** (§5) |

### 2.6 Meta / research (catalogued for completeness)

| Swarms feature | Category | ADE state today | Severity | Transferability |
|----------------|----------|----------------|----------|-----------------|
| AutoAgentBuilder (generated personas) | meta | ADE panes are real harness CLIs with operator-assigned roles | Small | Low → §5 |
| AutoSwarmBuilder (roster generator; own docs: last-resort) | meta | None | Small | Low → §5 |
| SocialAlgorithms (callable upload) | research | None | None | **Do-not-copy** (§5) |
| Topology playground (Fibonacci / Prime / Sigmoid …) | research | None | None | **Do-not-copy** (§5) |

---

## 3. What ADE already covers

Credit where due — these patterns exist and the plan should extend, not reinvent:

| ADE capability | Swarms analog | Why it counts | Evidence |
|----------------|---------------|---------------|----------|
| Wizard roster spawn | ConcurrentWorkflow / roster recipes | Multi-pane spawn with roles, worktrees, branches in one pass | `CommandCenter.tsx:1241-1289`, `wizard.tsx` |
| Broadcast / delegate | one-to-all dispatch (AtomicAgent fan-out) | Role-filtered delivery to N panes; only fan-*in* is missing | `FeaturePanels.tsx:698-781` → `CommandCenter.tsx:1113-1115` |
| Merge gate (12 checks, dry-run) | CouncilAsAJudge concept | Evaluation-before-merge with remediation text; `merge_lanes` real bridge is named future work † | `mergeGate.ts:4, 307-438` |
| RunbookRunner | SequentialWorkflow pacing | Ordered step machine with status transitions and bus events | `NextPathPanels.tsx:338-368` |
| statusBus | telemetry span consumer | Typed events with explicit provenance sources (`hooks`/`pty`/`state_blind`/`mock`) — span tree is an additive upgrade | `statusBus.ts:8-72` |
| Role labels + auto-pin + `ADE_ROLE` | HierarchicalSwarm director seed | Coordinator is *identified* everywhere; it only lacks an order channel | `types.ts:13`, `PaneGrid.tsx:107-114`, `lib.rs:411` |
| handoff.md export | autosave artifacts | Session summary with merge plan + MCP sections; export-only today | `handoff.ts:40` |
| localStorage persistence (recipes/presets/MCP/missions) | autosave artifacts (partial) | The persistence *mechanism* exists even though jobs don't use it | `FeaturePanels.tsx:90-118`, `mcpConfig.ts:249-275` |
| Worktree-per-pane | process isolation | Each agent gets an isolated cwd; materialized before spawn | `agent-bridge.ts:444-453` |

---

## 4. Priority shortlist

### P0 — prerequisites ADE needs regardless of swarms

| # | Item | Why first | Blocks |
|---|------|-----------|--------|
| 1 | Real `needs_input` / `tool_fail` detection (PTY-output watcher or harness hooks) | Currently **[mocked]** only (`agent-bridge.ts:331-399`; web preview banner admits "lifecycle mocked", `TerminalView.tsx:60-64`); the Rust host emits only `spawn_*` / `pty_output` / `exit` (`lib.rs:334, 353, 493, 519, 534, 638`) and has no output watcher | every reactive pattern |
| 2 | Per-pane scrollback ring buffer (capture `pty_output` before/at `term.write`) | `TerminalView.tsx:74-78` drops everything; xterm's visual buffer (`TerminalView.tsx:40`) isn't app-readable | MoA, MajorityVoting, GroupChat, reply aggregation |
| 3 | Swarm session entity (mission-scoped envelope for typed JSON messages) | No agent-to-agent channel exists; `host://agent` is pane-lifecycle only (`lib.rs:159`) | HierarchicalSwarm, MultiAgentRouter, handoffs |
| 4 | Implement `spawnRecipe()` + job/session persistence across relaunch | Stub today (`CommandCenter.tsx:545-549`); jobs die with the process (in-memory Maps) | all topologies surviving restart |

### P1 — high-transfer swarms patterns

| # | Item | Derived from |
|---|------|--------------|
| 1 | HierarchicalSwarm order protocol (`SwarmSpec{plan, orders[]}` as typed messages coordinator→workers; judge 0-10 score stage) | §2.2 — Blocker row |
| 2 | SwarmRouter-style strategy picker (enum of topologies in wizard/runbook) | §2.1 |
| 3 | AgentRearrange flow DSL (`"a -> b, c -> d"` + `.explain()`; note HITL was removed upstream) | §2.2 |
| 4 | MultiAgentRouter handoff JSON (`{handoffs:[{reasoning, agent_name, task}]}`) | §2.1 |
| 5 | MixtureOfAgents fan-out/fan-in (broadcast + aggregator pane + aggregated-reply panel) | §2.2 Large row |
| 6 | MajorityVoting (multi-loop consensus pane) | §2.3 |
| 7 | CouncilAsAJudge-style gate upgrade (judge panes feed merge-gate checks) | §2.3 + `mergeGate.ts:307-438` |
| 8 | HeavySwarm decomposition pre-flight (question-decomposer prompt to coordinator pane) | §2.2 |
| 9 | Per-pane `SESSION.md` memory layout (ContextCompressor archive/re-seed pattern) | §2.5 |
| 10 | Span-model bus events (mission = root span, pane turns = children; keep provenance labels) | §2.5 |

### P2 — nice-to-haves

| # | Item |
|---|------|
| 1 | PlannerWorkerSwarm task pool (claim-based delegation ledger) |
| 2 | AuctionSwarm bidding for task allocation |
| 3 | GraphWorkflow DAG runner on bus events |
| 4 | CronJob scheduled spawns/broadcasts |
| 5 | SpreadSheetSwarm-style CSV/JSON run-ledger export (export, not topology) |
| 6 | Team recipes as YAML/MD files (replace localStorage recipes) |
| 7 | BrainstormingSession / PeerReviewProcess as runbook templates |
| 8 | BatchedGridWorkflow |

---

## 5. Explicitly do-not-copy

| Swarms feature | Rejection |
|----------------|-----------|
| LiteLLM / ModelRouter | ADE delegates model choice to the external harness CLIs; there is no in-process LLM to route. |
| Tool registry | Tools belong to the harnesses; ADE already manages MCP bindings (`mcpConfig.ts`) — that's the right boundary. |
| Structured outputs (guidance-only, unvalidated) | Coercion needs an in-process LLM; ADE payloads must be convention + parser instead. |
| Vector RAG / shared memory objects | In-process memory objects cannot cross PTY boundaries. |
| Embedding routing (AgentRouter, ForestSwarm) | Embedding services are out of scope for a local-first desktop grid. |
| AOP / marketplace / X402 / hosted API | Hosted agent services conflict with the local-first product (`ade-api` exists for entitlements only). |
| Reasoning-agent strategies as code (reasoning-duo, self-consistency, reflexion router) | Per-LLM-call prompt tricks, unmeasurable at ADE's external-process layer. |
| Topology playground (Fibonacci / Prime / Sigmoid …) | Research toys; no build-engineering payload. |
| Domain roleplay rituals (TrialSimulation et al.) | Legal/medical simulations, not coding-tool flows; keep only Brainstorm + PeerReview as templates. |
| AutoSwarmBuilder as default | Swarms' own docs mark it last-resort; ADE's operator-first model doesn't want auto rosters. |
| AutoAgentBuilder | ADE panes are real CLI binaries with operator-assigned roles, not generated personas. |
| OpenTelemetry dependency | Copy the span *model* (mission root / pane children) — not the OTel stack + exporters. |
| CSV-as-config | CSV/JSON is an export ledger only; control-plane config stays typed. |
| SocialAlgorithms callable upload | Arbitrary Python callables cannot cross ADE's process boundary. |
| SwarmMatcher | Deleted upstream; do not resurrect. |
| SwarmRearrange | Not rejected — deferred: swarm-of-swarms needs workspaces-as-sub-swarms first; revisit after P1. |

---

## 6. Sources

Upstream ground truth (checked via repo + docs site for this analysis):

- GitHub README — <https://github.com/kyegomez/swarms>
- Architectures — <https://docs.swarms.world/architectures/overview> · <https://docs.swarms.world/architectures/structures-catalog>
- API reference — <https://docs.swarms.world/api/swarm-router> · <https://docs.swarms.world/api/agent-rearrange> · <https://docs.swarms.world/api/multi-agent-router> · <https://docs.swarms.world/api/hierarchical-swarm> · <https://docs.swarms.world/api/heavy-swarm> · <https://docs.swarms.world/api/group-chat> · <https://docs.swarms.world/api/mixture-of-agents> · <https://docs.swarms.world/api/majority-voting> · <https://docs.swarms.world/api/council-as-judge> · <https://docs.swarms.world/api/spreadsheet-swarm>
- Conversation / memory — <https://docs.swarms.world/api/conversation> · <https://docs.swarms.world/agents/agent-memory>
- Telemetry — <https://docs.swarms.world/deployment/telemetry>
- Secondary rows — <https://docs.swarms.world/api/sequential-workflow> · <https://docs.swarms.world/api/concurrent-workflow> · <https://docs.swarms.world/api/graph-workflow> · <https://docs.swarms.world/api/planner-worker-swarm> · <https://docs.swarms.world/api/swarm-rearrange> · <https://docs.swarms.world/api/round-robin-swarm> · <https://docs.swarms.world/api/batched-grid-workflow> · <https://docs.swarms.world/api/self-moa-seq> · <https://docs.swarms.world/api/llm-council> · <https://docs.swarms.world/api/debate-with-judge> · <https://docs.swarms.world/api/planner-generator-evaluator> · <https://docs.swarms.world/api/advisor-swarm> · <https://docs.swarms.world/api/skill-orchestra> · <https://docs.swarms.world/api/forest-swarm> · <https://docs.swarms.world/api/agent-router> · <https://docs.swarms.world/api/cron-job> · <https://docs.swarms.world/api/skills-manager> · <https://docs.swarms.world/api/auto-agent-builder> · <https://docs.swarms.world/api/auto-swarm-builder> · <https://docs.swarms.world/api/social-algorithms> · <https://docs.swarms.world/api/aop> · <https://docs.swarms.world/api/model-router> · <https://docs.swarms.world/cli/overview>
- ADE-side citations — in-repo `file:line` refs throughout §2–§3, verified 2026-08-05.
