/**
 * Agent bridge — desktop host IPC for spawn / PTY / worktrees.
 *
 * Web preview: honest mock PTY that emits job_id + lifecycle events.
 * Tauri host: invoke spawn_agent / kill_agent / worktree_* (see src-tauri).
 * Primary harness path: Claude Code (`claude`).
 *
 * ## Public surface
 * - `detectHost()` / `isDesktopHost()` — mode sniff (stable per session).
 * - `initHostBridge()` / `teardownHostBridge()` — bind / unbind Rust host
 *   events. Idempotent under Vite HMR; when `import.meta.hot` is available,
 *   disposal is registered automatically on module re-evaluation.
 * - `spawnAgent(req)` / `spawnClaude(opts)` — spawn a PTY job.
 * - `killAgent(jobId)` / `killPaneAgent(paneId)` / `killAllJobs()` — stop.
 * - `ptyWrite` / `ptyResize` — keystroke / geometry IPC (tauri path only).
 * - `subscribeHostEvents(fn)` — observer for {@link HostEvent} stream.
 * - `createWorktree` / `destroyWorktree` — git worktree lifecycle.
 * - `resolveHarnessCmd(harness, override?)` — harness id -> CLI token.
 *
 * ## Host event kinds
 * `spawn_queued | spawn_starting | spawn_running | spawn_error | spawn_warning
 *  | exit | needs_input | tool_fail | pty_output | stdout_line
 *  | worktree_created | worktree_destroyed | worktree_error`
 *
 * All kinds are mirrored onto the status bus (except `pty_output`, which is
 * terminal-only). See `statusBus.ts`.
 */

import { resolveHarness } from "../components/ade/harnesses";
import { honestTelemetry, publishStatus, type StatusSource } from "./statusBus";

export type HostMode = "web_mock" | "tauri";

/**
 * Input to {@link spawnAgent}. MCP fields (`mcpServerIds`, `mcpToolNames`,
 * `mcpPresetId`) are consumed by the Tauri spawn path to bind MCP servers
 * into the harness config at spawn time; the mock path logs the intended
 * binding onto the status timeline for UI honesty.
 */
export interface SpawnRequest {
  paneId: string;
  harness: string;
  cmd?: string;
  cwd: string;
  worktree?: string;
  role?: string;
  env?: Record<string, string>;
  workspaceId?: string;
  branch?: string;
  model?: string;
  initialPrompt?: string;
  /** MCP server ids to bind into the harness `.mcp.json` at spawn. */
  mcpServerIds?: string[];
  /** Explicit tool-name allowlist subset (derived from selected servers). */
  mcpToolNames?: string[];
  /** Named MCP preset selected in the wizard (informational + passthrough). */
  mcpPresetId?: string;
}

export interface SpawnJob {
  jobId: string;
  paneId: string;
  harness: string;
  status: "queued" | "starting" | "running" | "exited" | "error";
  pid?: number;
  error?: string;
  host: HostMode;
  cmd: string;
  cwd: string;
  worktree?: string;
  workspaceId?: string;
  startedAt: string;
}

export interface WorktreeRequest {
  root: string;
  path: string;
  branch: string;
}

export interface WorktreeResult {
  ok: boolean;
  path: string;
  destroyed?: boolean;
  created?: boolean;
  error?: string;
  host: HostMode;
  detail?: string;
}

/** Host → UI events (also mirrored on status bus). */
export type HostEventKind =
  | "spawn_queued"
  | "spawn_starting"
  | "spawn_running"
  | "spawn_error"
  | "spawn_warning"
  | "exit"
  | "needs_input"
  | "tool_fail"
  | "pty_output"
  | "stdout_line"
  | "worktree_created"
  | "worktree_destroyed"
  | "worktree_error";

export interface HostEvent {
  id: string;
  at: string;
  kind: HostEventKind;
  jobId?: string;
  paneId?: string;
  workspaceId?: string;
  harness?: string;
  message: string;
  source: StatusSource;
  code?: number;
  pid?: number;
  meta?: Record<string, unknown>;
  /** base64 PTY bytes on pty_output */
  data?: string;
}

type InvokeFn = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
type HostListener = (ev: HostEvent) => void;

const hostListeners = new Set<HostListener>();
const jobs = new Map<string, SpawnJob>();
const paneToJob = new Map<string, string>();
const allowedRoots = new Set<string>();
const mockTimers = new Map<string, number[]>();
/**
 * Deferred `initialPrompt` send timers, keyed by jobId. Tauri spawn needs a
 * short settle delay before the PTY is readable; we capture the timer so
 * kill/teardown can cancel it before it fires.
 */
const initialPromptTimers = new Map<string, number>();
/**
 * Unlisten handle returned by Tauri `listen("host://agent", …)`. Null when
 * the bridge is not currently bound. Cleared by {@link teardownHostBridge}.
 */
let unlistenHost: (() => void) | null = null;
/**
 * Latch guarding the async import + listen() registration so a second
 * `initHostBridge()` call while the first is still resolving does not stack
 * a duplicate listener.
 */
let listenInFlight: Promise<void> | null = null;

function getTauriInvoke(): InvokeFn | null {
  if (typeof window === "undefined") return null;
  const w = window as Window & {
    __TAURI_INTERNALS__?: { invoke?: InvokeFn };
    __TAURI__?: {
      core?: { invoke?: InvokeFn };
      invoke?: InvokeFn;
    };
  };
  return (
    w.__TAURI__?.core?.invoke ??
    w.__TAURI__?.invoke ??
    w.__TAURI_INTERNALS__?.invoke ??
    null
  );
}

export function detectHost(): HostMode {
  if (typeof window === "undefined") return "web_mock";
  if (getTauriInvoke() || (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__) {
    return "tauri";
  }
  return "web_mock";
}

export function isDesktopHost(): boolean {
  return detectHost() === "tauri";
}

export async function registerWorktreeRoot(root: string): Promise<void> {
  if (!root?.trim()) return;
  const norm = root.replace(/\/$/, "");
  allowedRoots.add(norm);
  if (detectHost() === "tauri") {
    try {
      await invokeTauri("register_allowed_root", { root: norm });
    } catch {
      // Host will fail-closed on spawn/destroy if registration never lands.
    }
  }
}

export function getAllowedRoots(): string[] {
  return [...allowedRoots];
}

export function isPathScoped(path: string): boolean {
  if (allowedRoots.size === 0) return false;
  const norm = path.replace(/\/$/, "");
  for (const root of allowedRoots) {
    if (norm === root || norm.startsWith(`${root}/`)) return true;
  }
  return false;
}

async function invokeTauri<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const inv = getTauriInvoke();
  if (!inv) throw new Error("Tauri invoke unavailable");
  return (await inv(cmd, args)) as T;
}

function emitHost(partial: Omit<HostEvent, "id" | "at"> & { id?: string; at?: string }): HostEvent {
  const ev: HostEvent = {
    id: partial.id ?? `he_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    at: partial.at ?? new Date().toISOString(),
    kind: partial.kind,
    jobId: partial.jobId,
    paneId: partial.paneId,
    workspaceId: partial.workspaceId,
    harness: partial.harness,
    message: partial.message,
    source: partial.source,
    code: partial.code,
    pid: partial.pid,
    meta: partial.meta,
    data: partial.data,
  };
  // Isolate subscribers: one throwing listener must not abort its siblings
  // (mirrors the statusBus subscriber-isolation pattern).
  for (const fn of hostListeners) {
    try {
      fn(ev);
    } catch (err) {
      // Surface but do not propagate — host event fan-out must be resilient.
      // eslint-disable-next-line no-console
      console.error("[agent-bridge] host listener threw", err);
    }
  }

  // Prune finished jobs so the maps don't grow unbounded over a session.
  if (ev.kind === "exit" && ev.jobId) {
    const job = jobs.get(ev.jobId);
    if (job) job.status = "exited";
    if (ev.paneId && paneToJob.get(ev.paneId) === ev.jobId) paneToJob.delete(ev.paneId);
    jobs.delete(ev.jobId);
  }

  // PTY bytes stream to terminals only — never into the status timeline.
  if (ev.kind === "pty_output") return ev;

  // Mirror onto status bus for Timeline
  const statusKind =
    ev.kind === "needs_input"
      ? "needs_input"
      : ev.kind === "tool_fail"
        ? "tool_fail"
        : ev.kind === "worktree_created" ||
            ev.kind === "worktree_destroyed" ||
            ev.kind === "worktree_error"
          ? "worktree"
          : ev.kind.startsWith("spawn") || ev.kind === "exit"
            ? "spawn"
            : "status";

  publishStatus({
    kind: statusKind,
    paneId: ev.paneId,
    workspaceId: ev.workspaceId,
    message: ev.message,
    source: ev.source,
    status:
      ev.kind === "needs_input"
        ? "needs_input"
        : ev.kind === "tool_fail"
          ? "error"
          : ev.kind === "spawn_running"
            ? "working"
            : ev.kind === "exit"
              ? "idle"
              : undefined,
    telemetry: honestTelemetry(
      (ev.harness ? resolveHarness(ev.harness)?.telemetry : undefined) ?? "limited",
    ),
  });

  return ev;
}

export function subscribeHostEvents(fn: HostListener): () => void {
  hostListeners.add(fn);
  return () => hostListeners.delete(fn);
}

/**
 * Unbind the Rust `host://agent` event listener and cancel any pending
 * initial-prompt timers. Safe to call multiple times and safe to call
 * before `initHostBridge()` has ever run.
 *
 * After teardown, `initHostBridge()` may be called again to re-bind —
 * this is the HMR contract: dispose calls teardown, the re-evaluated
 * module's effect calls init.
 */
export function teardownHostBridge(): void {
  if (unlistenHost) {
    try {
      unlistenHost();
    } catch {
      /* already torn down — Tauri may invalidate the handle */
    }
    unlistenHost = null;
  }
  if (typeof window !== "undefined") {
    for (const t of initialPromptTimers.values()) window.clearTimeout(t);
  }
  initialPromptTimers.clear();
}

/**
 * Bridge Rust `host://agent` events (incl. pty_output) into hostListeners.
 *
 * Idempotent under Vite HMR: a prior binding is torn down before
 * re-binding, so hot-reload does not stack duplicate listeners. The
 * `UnlistenFn` returned by Tauri's `listen` is stored module-wide and
 * released by {@link teardownHostBridge}. When `import.meta.hot` is
 * available, disposal is registered automatically.
 *
 * Concurrent-call guard: if `initHostBridge()` is called while a previous
 * registration is still mid-`await` (e.g. two components mounting in the
 * same tick), the second call returns immediately and lets the in-flight
 * registration win — no duplicate listener is attached.
 *
 * Residual race: events emitted by Rust between the Tauri process start
 * and the completion of `listen()` are not replayed and may be missed.
 * The bridge should be initialised as early as the UI can mount.
 */
export function initHostBridge(): void {
  if (detectHost() !== "tauri") return;
  if (listenInFlight) {
    // Another call is mid-registration; let it finish rather than stacking.
    void listenInFlight;
    return;
  }
  if (unlistenHost) {
    // Already bound. Re-entry without teardown would leak a listener.
    return;
  }
  listenInFlight = (async () => {
    try {
      const { listen } = await import("@tauri-apps/api/event");
      const unlisten = await listen<{
        kind: string;
        jobId: string;
        paneId: string;
        harness: string;
        message: string;
        pid?: number;
        code?: number;
        data?: string;
      }>("host://agent", ({ payload }) => {
        emitHost({
          kind: payload.kind as HostEventKind,
          jobId: payload.jobId,
          paneId: payload.paneId,
          harness: payload.harness,
          message: payload.message,
          pid: payload.pid,
          code: payload.code,
          data: payload.data,
          source: "pty",
        });
      });
      unlistenHost = unlisten;
      if (import.meta.hot) {
        import.meta.hot.dispose(() => teardownHostBridge());
      }
    } catch (err) {
      // Allow retry on next mount — do not leave a stale latch.
      publishStatus({
        kind: "system",
        message: `host event bridge failed: ${err}`,
        source: "pty",
      });
    } finally {
      listenInFlight = null;
    }
  })();
  void listenInFlight;
}

/**
 * Kill every tracked job (fleet close / app teardown). Mirrors the
 * per-job {@link killAgent} contract: mock timers and pending
 * `initialPrompt` sends are cancelled, Tauri invocations fire, and local
 * `jobs` / `paneToJob` maps are pruned immediately rather than waiting
 * for Rust exit events.
 */
export async function killAllJobs(): Promise<number> {
  const live = [...jobs.values()].filter(
    (j) => j.status === "running" || j.status === "starting" || j.status === "queued",
  );
  for (const j of live) {
    clearMockTimers(j.jobId);
    const promptTimer = initialPromptTimers.get(j.jobId);
    if (promptTimer !== undefined) {
      if (typeof window !== "undefined") window.clearTimeout(promptTimer);
      initialPromptTimers.delete(j.jobId);
    }
    if (detectHost() === "tauri") {
      try {
        await invokeTauri("kill_agent", { jobId: j.jobId });
      } catch {
        /* process may already be gone */
      }
    }
    j.status = "exited";
  }
  // Belt-and-braces: clear any stragglers that were not in `live`.
  if (typeof window !== "undefined") {
    for (const t of initialPromptTimers.values()) window.clearTimeout(t);
  }
  initialPromptTimers.clear();
  jobs.clear();
  paneToJob.clear();
  return live.length;
}

/** Raw or submit-mode keystrokes to a pane's PTY. */
export async function ptyWrite(paneId: string, text: string, submit: boolean): Promise<boolean> {
  if (detectHost() !== "tauri") return false;
  try {
    return await invokeTauri<boolean>("pty_write", { paneId, text, submit });
  } catch {
    return false;
  }
}

export async function ptyResize(paneId: string, cols: number, rows: number): Promise<boolean> {
  if (detectHost() !== "tauri") return false;
  try {
    return await invokeTauri<boolean>("pty_resize", { paneId, cols, rows });
  } catch {
    return false;
  }
}

/**
 * Resolve CLI token for a harness id. Mirrors the alias set in
 * `harnesses.ts` so callers using either "bash" or the "shell" alias
 * land on the same command.
 */
export function resolveHarnessCmd(harness: string, override?: string): string {
  if (override) return override;
  const h = harness.toLowerCase();
  if (h === "claude" || h === "claude-code") return "claude";
  if (h === "cursor") return "cursor-agent";
  if (h === "codex") return "codex";
  if (h === "grok") return "grok";
  if (h === "opencode") return "opencode";
  if (h === "bash" || h === "shell") return "bash";
  return harness;
}

function newJobId(paneId: string): string {
  return `job_${paneId}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
}

function clearMockTimers(jobId: string) {
  const ids = mockTimers.get(jobId);
  if (!ids) return;
  for (const t of ids) window.clearTimeout(t);
  mockTimers.delete(jobId);
}

/** Mock PTY lifecycle for UI preview — emits real-shaped events. */
function scheduleMockLifecycle(job: SpawnJob) {
  if (typeof window === "undefined") return;
  const timers: number[] = [];
  const src: StatusSource = "mock";

  timers.push(
    window.setTimeout(() => {
      job.status = "starting";
      emitHost({
        kind: "spawn_starting",
        jobId: job.jobId,
        paneId: job.paneId,
        workspaceId: job.workspaceId,
        harness: job.harness,
        message: `Starting ${job.cmd} in ${job.worktree ?? job.cwd}`,
        source: src,
      });
    }, 120),
  );

  timers.push(
    window.setTimeout(() => {
      job.status = "running";
      job.pid = 10_000 + Math.floor(Math.random() * 50_000);
      emitHost({
        kind: "spawn_running",
        jobId: job.jobId,
        paneId: job.paneId,
        workspaceId: job.workspaceId,
        harness: job.harness,
        message: `PTY running job=${job.jobId} pid=${job.pid} (${job.host})`,
        source: src,
        pid: job.pid,
        meta: { pid: job.pid },
      });
    }, 400),
  );

  // Claude path: occasional needs_input / tool events for demo honesty
  if (job.harness.includes("claude") || job.cmd === "claude") {
    timers.push(
      window.setTimeout(() => {
        if (job.status !== "running") return;
        emitHost({
          kind: "needs_input",
          jobId: job.jobId,
          paneId: job.paneId,
          workspaceId: job.workspaceId,
          harness: job.harness,
          message: "Claude needs approval for tool use (mock)",
          source: "hooks",
        });
      }, 4500),
    );
  } else {
    timers.push(
      window.setTimeout(() => {
        if (job.status !== "running") return;
        emitHost({
          kind: "tool_fail",
          jobId: job.jobId,
          paneId: job.paneId,
          workspaceId: job.workspaceId,
          harness: job.harness,
          message: `Tool failure on ${job.harness} (mock limited telemetry)`,
          source: "state_blind",
        });
      }, 6000),
    );
  }

  mockTimers.set(job.jobId, timers);
}

/**
 * Spawn a PTY-backed agent for a pane.
 *
 * **Tauri path** — materializes the git worktree (if requested), invokes
 * `spawn_agent` on the Rust host (passing MCP bindings through), and
 * schedules a deferred `initialPrompt` send once the PTY is readable.
 *
 * **Mock path** — emits a real-shaped lifecycle event sequence on timers
 * so the web preview renders an honest Timeline. MCP bindings, if any,
 * are logged on the timeline rather than silently dropped.
 *
 * Re-spawning an existing pane kills the prior job first so no orphan
 * PTY is leaked across restarts.
 */
export async function spawnAgent(req: SpawnRequest): Promise<SpawnJob> {
  const host = detectHost();
  const cmd = resolveHarnessCmd(req.harness, req.cmd);
  const jobId = newJobId(req.paneId);

  // Re-spawning a pane must not orphan the prior process.
  const prevJobId = paneToJob.get(req.paneId);
  if (prevJobId && prevJobId !== jobId) {
    const prev = jobs.get(prevJobId);
    if (prev && (prev.status === "running" || prev.status === "starting")) {
      void killAgent(prevJobId);
    } else {
      jobs.delete(prevJobId);
    }
    paneToJob.delete(req.paneId);
  }

  const base: SpawnJob = {
    jobId,
    paneId: req.paneId,
    harness: req.harness,
    status: "queued",
    host,
    cmd,
    cwd: req.cwd,
    worktree: req.worktree,
    workspaceId: req.workspaceId,
    startedAt: new Date().toISOString(),
  };

  emitHost({
    kind: "spawn_queued",
    jobId,
    paneId: req.paneId,
    workspaceId: req.workspaceId,
    harness: req.harness,
    message: `Spawn queued: ${cmd} · ${req.harness}`,
    source: host === "tauri" ? "pty" : "mock",
  });

  if (host === "tauri") {
    // Materialize the worktree before spawn so the PTY has a real cwd.
    let worktreeAbs = req.worktree;
    if (req.worktree && !req.worktree.startsWith("/")) {
      worktreeAbs = `${req.cwd.replace(/\/$/, "")}/${req.worktree}`;
      const wtResult = await createWorktree({
        root: req.cwd,
        path: worktreeAbs,
        branch: req.branch ?? `ade/${req.paneId}`,
      });
      if (!wtResult.ok) {
        // If the git worktree didn't materialize, spawn_agent would fail with
        // "spawn cwd missing" — short-circuit and surface the real git error.
        const errorMsg = `worktree create failed: ${wtResult.error ?? "unknown git error"}`;
        const failed: SpawnJob = { ...base, status: "error", error: errorMsg };
        jobs.set(jobId, failed);
        paneToJob.set(req.paneId, jobId);
        emitHost({
          kind: "spawn_error",
          jobId,
          paneId: req.paneId,
          workspaceId: req.workspaceId,
          harness: req.harness,
          message: errorMsg,
          source: "git",
        });
        return failed;
      }
    }

    try {
      const result = await invokeTauri<{
        jobId?: string;
        job_id?: string;
        pid?: number;
        status?: string;
      }>("spawn_agent", {
        // Tauri v2 binds command args by Rust parameter name -> nest under `req`.
        // MCP fields pass through to Rust, which writes them into the harness
        // `.mcp.json` before exec. All three are optional.
        req: {
          paneId: req.paneId,
          harness: req.harness,
          cmd,
          cwd: req.cwd,
          worktree: worktreeAbs,
          role: req.role,
          branch: req.branch,
          model: req.model,
          env: req.env ?? {},
          mcpServerIds: req.mcpServerIds,
          mcpToolNames: req.mcpToolNames,
          mcpPresetId: req.mcpPresetId,
        },
      });
      const jid = result.jobId ?? result.job_id ?? jobId;
      const job: SpawnJob = {
        ...base,
        jobId: jid,
        worktree: worktreeAbs,
        status: "running",
        pid: result.pid,
      };
      jobs.set(jid, job);
      paneToJob.set(req.paneId, jid);
      // spawn_running arrives from the Rust host via initHostBridge.
      if (req.initialPrompt) {
        // Capture the timer so killAgent / teardown can cancel it. Guard the
        // send with a job-exists check: the pane may have been killed inside
        // the settle window.
        const timer = window.setTimeout(() => {
          initialPromptTimers.delete(jid);
          const stillAlive = jobs.get(jid);
          if (stillAlive && stillAlive.status === "running") {
            void ptyWrite(req.paneId, req.initialPrompt!, true);
          }
        }, 800);
        initialPromptTimers.set(jid, timer);
      }
      return job;
    } catch (e) {
      const job: SpawnJob = {
        ...base,
        status: "error",
        error: e instanceof Error ? e.message : String(e),
      };
      jobs.set(jobId, job);
      paneToJob.set(req.paneId, jobId);
      emitHost({
        kind: "spawn_error",
        jobId,
        paneId: req.paneId,
        workspaceId: req.workspaceId,
        harness: req.harness,
        message: job.error ?? "spawn failed",
        source: "pty",
      });
      return job;
    }
  }

  // Web mock
  jobs.set(jobId, base);
  paneToJob.set(req.paneId, jobId);
  // Surface intended MCP binding on the timeline so the mock UI honestly
  // shows what would be wired under a real Tauri host.
  if (req.mcpServerIds?.length || req.mcpPresetId) {
    emitHost({
      kind: "spawn_warning",
      jobId,
      paneId: req.paneId,
      workspaceId: req.workspaceId,
      harness: req.harness,
      message: [
        `MCP binding (mock):`,
        req.mcpServerIds?.length ? `servers=[${req.mcpServerIds.join(",")}]` : null,
        req.mcpToolNames?.length ? `tools=[${req.mcpToolNames.join(",")}]` : null,
        req.mcpPresetId ? `preset=${req.mcpPresetId}` : null,
      ]
        .filter(Boolean)
        .join(" "),
      source: "mock",
      meta: {
        mcpServerIds: req.mcpServerIds,
        mcpToolNames: req.mcpToolNames,
        mcpPresetId: req.mcpPresetId,
      },
    });
  }
  scheduleMockLifecycle(base);
  return base;
}

/** Convenience: spawn Claude Code for a pane. */
export async function spawnClaude(opts: {
  paneId: string;
  cwd: string;
  worktree?: string;
  role?: string;
  workspaceId?: string;
}): Promise<SpawnJob> {
  return spawnAgent({
    paneId: opts.paneId,
    harness: "claude-code",
    cmd: "claude",
    cwd: opts.cwd,
    worktree: opts.worktree,
    role: opts.role,
    workspaceId: opts.workspaceId,
  });
}

/**
 * Stop a running job. On the Tauri path, the local `jobs` / `paneToJob`
 * maps are pruned immediately after the `kill_agent` invoke resolves —
 * we do not wait for the Rust exit event, which can be delayed or lost
 * if the window is closing. Any pending `initialPrompt` timer is cleared
 * so a kill within the settle window does not send a ghost keystroke.
 */
export async function killAgent(jobId: string): Promise<boolean> {
  const host = detectHost();
  const job = jobs.get(jobId);
  clearMockTimers(jobId);
  const promptTimer = initialPromptTimers.get(jobId);
  if (promptTimer !== undefined) {
    if (typeof window !== "undefined") window.clearTimeout(promptTimer);
    initialPromptTimers.delete(jobId);
  }

  if (host === "tauri") {
    try {
      await invokeTauri("kill_agent", { jobId });
    } catch {
      // Process may already be gone — still prune local state so the UI
      // does not keep a zombie entry.
    }
    // Prune immediately: the Rust exit event may be delayed or lost
    // (e.g. window close race). The reaper's exit event, if it arrives,
    // is a no-op against an already-deleted entry.
    if (job) {
      job.status = "exited";
      if (job.paneId && paneToJob.get(job.paneId) === jobId) paneToJob.delete(job.paneId);
    }
    jobs.delete(jobId);
    return true;
  }

  if (job) job.status = "exited";
  emitHost({
    kind: "exit",
    jobId,
    paneId: job?.paneId,
    workspaceId: job?.workspaceId,
    harness: job?.harness,
    message: `Mock job ${jobId} exited`,
    source: "mock",
    code: 0,
  });
  return true;
}

export async function killPaneAgent(paneId: string): Promise<boolean> {
  const jobId = paneToJob.get(paneId);
  if (!jobId) return false;
  const ok = await killAgent(jobId);
  paneToJob.delete(paneId);
  return ok;
}

export async function createWorktree(req: WorktreeRequest): Promise<WorktreeResult> {
  const host = detectHost();
  await registerWorktreeRoot(req.root);
  if (!isPathScoped(req.path)) {
    const r: WorktreeResult = {
      ok: false,
      path: req.path,
      error: "path_not_in_allowed_roots",
      host,
    };
    emitHost({
      kind: "worktree_error",
      message: `create blocked: ${req.path}`,
      source: host === "tauri" ? "git" : "mock",
    });
    return r;
  }
  if (host === "tauri") {
    try {
      await invokeTauri("worktree_create", {
        req: { root: req.root, path: req.path, branch: req.branch },
      });
      emitHost({
        kind: "worktree_created",
        message: `Created worktree ${req.path} @ ${req.branch}`,
        source: "git",
      });
      return { ok: true, path: req.path, created: true, host };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      emitHost({
        kind: "worktree_error",
        message: `create failed: ${error}`,
        source: "git",
      });
      return { ok: false, path: req.path, error, host };
    }
  }
  emitHost({
    kind: "worktree_created",
    message: `Mock created worktree ${req.path}`,
    source: "mock",
  });
  return { ok: true, path: req.path, created: true, host: "web_mock", detail: "mock" };
}

export async function destroyWorktree(
  path: string,
  opts?: { force?: boolean; paneId?: string; root?: string; branch?: string },
): Promise<WorktreeResult> {
  const host = detectHost();
  if (!isPathScoped(path)) {
    emitHost({
      kind: "worktree_error",
      paneId: opts?.paneId,
      message: `destroy blocked (path scope): ${path}`,
      source: host === "tauri" ? "git" : "mock",
    });
    return { ok: false, path, error: "path_not_in_allowed_roots", host };
  }
  if (host === "tauri") {
    try {
      const detail = await invokeTauri<{ ok?: boolean; detail?: string } | void>(
        "worktree_destroy",
        {
          path,
          force: opts?.force ?? true,
          root: opts?.root ?? null,
          branch: opts?.branch ?? null,
        },
      );
      emitHost({
        kind: "worktree_destroyed",
        paneId: opts?.paneId,
        message: `Destroyed worktree ${path}`,
        source: "git",
        meta: detail && typeof detail === "object" ? (detail as Record<string, unknown>) : {},
      });
      return {
        ok: true,
        path,
        destroyed: true,
        host,
        detail: detail && typeof detail === "object" ? detail.detail : undefined,
      };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      emitHost({
        kind: "worktree_error",
        paneId: opts?.paneId,
        message: `destroy failed: ${error}`,
        source: "git",
      });
      return { ok: false, path, error, host };
    }
  }
  emitHost({
    kind: "worktree_destroyed",
    paneId: opts?.paneId,
    message: `Mock destroyed worktree ${path}`,
    source: "mock",
  });
  return { ok: true, path, destroyed: true, host: "web_mock", detail: "mock_destroy" };
}

export function getJob(jobId: string): SpawnJob | undefined {
  return jobs.get(jobId);
}

export function getJobForPane(paneId: string): SpawnJob | undefined {
  const id = paneToJob.get(paneId);
  return id ? jobs.get(id) : undefined;
}

export function listJobs(): SpawnJob[] {
  return [...jobs.values()];
}

export function hostBannerText(host: HostMode = detectHost()): string {
  return host === "tauri"
    ? "Desktop host — Claude PTY + worktrees live"
    : "UI preview — Claude spawn emits mock job events until Tauri";
}
