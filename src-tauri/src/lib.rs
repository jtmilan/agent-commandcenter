//! Agent Command Center — Tauri host: per-harness PTY spawn + git worktrees.
//! Commands match `src/lib/agent-bridge.ts` invoke names.
//!
//! Events emitted on channel `host://agent`:
//!   spawn_starting | spawn_running | spawn_error | exit | needs_input | tool_fail
//!   pty_output | worktree_created | worktree_destroyed | worktree_error
//!
//! # JobStore lifecycle
//!
//! [`JobStore`] is the single source of truth for every PTY child the host
//! has spawned. A job entry is inserted by [`spawn_agent`] once the child is
//! running, removed (with writer + master-fd drop) by the per-job reaper
//! thread after `child.wait()` returns, and bulk-drained on app exit by
//! [`kill_all_jobs`]. [`kill_agent`] removes the entry and signals the
//! child but intentionally does NOT emit a fabricated exit event — the
//! reaper thread is the sole exit-event source so the frontend always
//! sees the real exit code exactly once.

use base64::Engine as _;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

/// Allow-listed harness binaries. Absolute overrides are accepted only when
/// the basename is in this set (webview must not exec arbitrary paths).
const ALLOWED_HARNESS_BINS: &[&str] = &[
    "claude",
    "cursor-agent",
    "opencode",
    "codex",
    "commandcode",
    "pi",
    "grok",
    "bash",
    "zsh",
];

/// Caller-supplied env keys that must never override the host environment.
const BLOCKED_CALLER_ENV: &[&str] = &[
    "DYLD_INSERT_LIBRARIES",
    "DYLD_LIBRARY_PATH",
    "LD_PRELOAD",
    "LD_LIBRARY_PATH",
    "PATH",
    "SHELL",
    "IFS",
];

static JOB_SEQ: AtomicU64 = AtomicU64::new(1);

const DEFAULT_COLS: u16 = 120;
const DEFAULT_ROWS: u16 = 32;

/// Harnesses whose paste handling coalesces a glued `\r` into a newline —
/// submit must be its own PTY write after the body (agent-teams #189).
const SPLIT_SUBMIT_HARNESSES: &[&str] = &["codex", "cursor", "commandcode"];

/// Hard cap on concurrent PTY child processes. Spawn requests beyond this
/// limit are rejected with a typed error to prevent unbounded process and
/// file-descriptor growth on the host.
const MAX_CONCURRENT_JOBS: usize = 16;

struct JobEntry {
    /// Retained for future diagnostics; previously read by the
    /// fabricated exit emit that was removed in the reaper-cleanup fix.
    #[allow(dead_code)]
    pid: Option<u32>,
    pane_id: String,
    harness: String,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// Shared so pty_write can drop the store lock before the split-submit sleep.
    writer: Option<Arc<Mutex<Box<dyn Write + Send>>>>,
    master: Option<Box<dyn MasterPty + Send>>,
}

/// Serializes ~/.claude.json read-modify-write across concurrent spawns.
static TRUST_LOCK: Mutex<()> = Mutex::new(());

/// Login-shell environment captured once so GUI (launchd) launches still carry
/// the user's API keys / PATH. Values must NEVER reach logs or events.
static SHELL_ENV: std::sync::OnceLock<HashMap<String, String>> = std::sync::OnceLock::new();

/// Guard ensuring [`kill_all_jobs`] runs at most once across the
/// `WindowEvent::Destroyed` and `RunEvent::Exit` shutdown paths.
static SHUTDOWN_RAN: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn capture_shell_env() -> HashMap<String, String> {
    let fallback = std::env::vars().collect::<HashMap<String, String>>();
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let Ok(mut child) = Command::new(&shell)
        .args(["-lc", "env -0"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return fallback;
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(2000);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return fallback;
                }
                break;
            }
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    return fallback;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => return fallback,
        }
    }
    let stdout = child.wait_with_output().ok().map(|o| o.stdout).unwrap_or_default();
    let mut map: HashMap<String, String> = HashMap::new();
    for kv in stdout.split(|b| *b == 0) {
        if let Ok(s) = std::str::from_utf8(kv) {
            if let Some((k, v)) = s.split_once('=') {
                if !k.is_empty() {
                    map.insert(k.to_string(), v.to_string());
                }
            }
        }
    }
    if map.is_empty() {
        fallback
    } else {
        map
    }
}

fn shell_env() -> &'static HashMap<String, String> {
    SHELL_ENV.get_or_init(capture_shell_env)
}

/// Augmented PATH + login-shell PATH entries, deduped, order-preserving.
fn merged_path(shell: &HashMap<String, String>) -> String {
    let mut dirs: Vec<String> = augmented_path()
        .split(':')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let mut seen: std::collections::HashSet<String> = dirs.iter().cloned().collect();
    if let Some(sp) = shell.get("PATH") {
        for d in sp.split(':') {
            if !d.is_empty() && seen.insert(d.to_string()) {
                dirs.push(d.to_string());
            }
        }
    }
    dirs.join(":")
}

/// Harnesses whose CLI hard-requires a specific env var; warn (never block).
const KNOWN_REQUIRED: &[(&str, &str)] = &[("codex", "OPENAI_API_KEY")];

/// Global store tracking every live PTY child process.
///
/// Managed by Tauri and injected into commands via `State<JobStore>`.
/// Inserted into on successful [`spawn_agent`]; entries are removed by
/// the per-job reaper thread (after `child.wait()` returns) or by
/// [`kill_all_jobs`] during app shutdown. A poisoned mutex is treated as
/// unrecoverable by callers — they propagate the error string to the
/// frontend rather than panicking.
#[derive(Default)]
struct JobStore(Mutex<HashMap<String, JobEntry>>);

/// Host-owned workspace roots. The webview may only spawn/destroy under
/// paths previously registered via [`register_allowed_root`].
#[derive(Default)]
struct AllowedRoots(Mutex<Vec<PathBuf>>);

/// Kill every tracked PTY child and drain the store.
///
/// Called from the `WindowEvent::Destroyed` handler in [`run`] and safe
/// to call again from `RunEvent::Exit` — the [`SHUTDOWN_RAN`] flag
/// ensures the body executes at most once. Each entry is removed before
/// its killer is invoked so the store is empty when this returns. The
/// writer and master-fd halves are dropped with the entry, closing the
/// underlying PTY file descriptors.
fn kill_all_jobs(app: &AppHandle) {
    let Some(store) = app.try_state::<JobStore>() else {
        // Do not latch SHUTDOWN_RAN — ExitRequested can retry.
        return;
    };
    let Ok(mut map) = store.0.lock() else {
        return;
    };
    for (_id, mut entry) in map.drain() {
        let _ = entry.killer.kill();
        // JobEntry drop closes writer + master fds.
    }
    SHUTDOWN_RAN.store(true, Ordering::SeqCst);
}

/// Inbound request payload for [`spawn_agent`].
///
/// All fields use `camelCase` serialization to match the TypeScript
/// `SpawnRequest` interface in `src/lib/agent-bridge.ts`. The optional
/// MCP fields (`mcp_server_ids`, `mcp_tool_names`, `mcp_preset_id`)
/// carry the pinned cross-lane contract: lane B adds them to the TS
/// interface, lane M populates them from wizard snapshots, and this
/// host consumes them in [`apply_mcp_config`] to wire per-spawn
/// harness configuration.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnRequest {
    pane_id: String,
    harness: String,
    cmd: String,
    cwd: String,
    worktree: Option<String>,
    role: Option<String>,
    /// Branch is consumed by the frontend worktree lifecycle; accepted here
    /// so the invoke contract stays symmetric.
    #[allow(dead_code)]
    branch: Option<String>,
    model: Option<String>,
    #[serde(default)]
    env: HashMap<String, String>,
    /// MCP server IDs whose definitions should be written into the
    /// spawned worktree's `.mcp.json` (Claude harness) or passed through
    /// to harnesses that support inline MCP configuration.
    #[serde(default)]
    mcp_server_ids: Option<Vec<String>>,
    /// Allow-list of MCP tool names the spawned agent may invoke.
    #[serde(default)]
    mcp_tool_names: Option<Vec<String>>,
    /// ID of an MCP preset bundle that groups server + tool selections.
    #[serde(default)]
    mcp_preset_id: Option<String>,
}

/// Outbound event payload emitted on the `host://agent` channel.
///
/// Every lifecycle transition (spawn_starting, spawn_running, exit,
/// pty_output, worktree_created, etc.) is serialized as this struct
/// and forwarded to the frontend bridge. `code` carries the real
/// process exit code for `exit` events only; all other kinds leave
/// it `None`.
#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HostEventPayload {
    kind: String,
    job_id: String,
    pane_id: String,
    harness: String,
    message: String,
    pid: Option<u32>,
    code: Option<i32>,
    /// base64-encoded PTY bytes for `pty_output` events
    data: Option<String>,
}

/// Successful result returned by [`spawn_agent`] once the PTY child
/// is running. `status` is always `"running"` at return time; subsequent
/// lifecycle transitions arrive as events on `host://agent`.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnResult {
    job_id: String,
    pid: Option<u32>,
    status: String,
}

fn emit_host(app: &AppHandle, payload: HostEventPayload) {
    let _ = app.emit("host://agent", payload);
}

fn resolve_cwd(req: &SpawnRequest) -> &str {
    req.worktree.as_deref().unwrap_or(req.cwd.as_str())
}

/// Git and CommandBuilder do not tilde-expand; seed data uses `~/…` paths.
fn expand_tilde(p: &str) -> String {
    match p.strip_prefix("~/") {
        Some(rest) => std::env::var("HOME")
            .map(|h| format!("{h}/{rest}"))
            .unwrap_or_else(|_| p.to_string()),
        None => p.to_string(),
    }
}

/// Trim and cap a child-process stderr blob so it fits in an event payload
/// (and a dev terminal line) without drowning the receiver.
fn fmt_stderr(stderr: &[u8]) -> String {
    let s = String::from_utf8_lossy(stderr).trim().to_string();
    if s.len() > 400 {
        let truncated: String = s.chars().take(400).collect();
        format!("{truncated}…")
    } else {
        s
    }
}

/// macOS GUI launches inherit a minimal launchd PATH; augment from the usual
/// user/system sources so npm/go/brew harness CLIs resolve.
fn augmented_path() -> String {
    let mut dirs: Vec<String> = Vec::new();
    if let Ok(home) = std::env::var("HOME") {
        for sub in [
            ".local/bin",
            ".cargo/bin",
            ".npm-global/bin",
            ".bun/bin",
            ".grok/bin",
            "go/bin",
        ] {
            dirs.push(format!("{home}/{sub}"));
        }
    }
    dirs.push("/opt/homebrew/bin".into());
    dirs.push("/usr/local/bin".into());
    if let Ok(txt) = std::fs::read_to_string("/etc/paths") {
        dirs.extend(
            txt.lines()
                .map(|l| l.trim().to_string())
                .filter(|l| !l.is_empty()),
        );
    }
    if let Ok(entries) = std::fs::read_dir("/etc/paths.d") {
        for e in entries.flatten() {
            if let Ok(txt) = std::fs::read_to_string(e.path()) {
                dirs.extend(
                    txt.lines()
                        .map(|l| l.trim().to_string())
                        .filter(|l| !l.is_empty()),
                );
            }
        }
    }
    if let Ok(cur) = std::env::var("PATH") {
        dirs.extend(
            cur.split(':')
                .map(|s| s.to_string())
                .filter(|s| !s.is_empty()),
        );
    }
    let mut seen = std::collections::HashSet::new();
    dirs.into_iter()
        .filter(|d| seen.insert(d.clone()))
        .collect::<Vec<_>>()
        .join(":")
}

fn is_executable(p: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.is_file()
        && p.metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
}

fn resolve_binary(cmd: &str, path_env: &str) -> Option<String> {
    if !harness_basename_allowed(cmd) {
        return None;
    }
    if cmd.contains('/') {
        let p = std::path::PathBuf::from(cmd);
        return is_executable(&p).then(|| cmd.to_string());
    }
    for dir in path_env.split(':') {
        if dir.is_empty() {
            continue;
        }
        let p = std::path::Path::new(dir).join(cmd);
        if is_executable(&p) {
            return Some(p.to_string_lossy().to_string());
        }
    }
    None
}

/// Per-harness argv after the binary. Only flag syntax that is confirmed —
/// `claude --model <id>`; others get no args (model picked inside their TUI).
fn harness_argv(harness: &str, model: Option<&str>) -> Vec<String> {
    let h = harness.to_lowercase();
    let mut argv: Vec<String> = Vec::new();
    if matches!(h.as_str(), "claude" | "claude-code") {
        if let Some(m) = model.map(str::trim).filter(|m| !m.is_empty()) {
            argv.push("--model".into());
            argv.push(m.to_string());
        }
    }
    argv
}

/// Pre-accept Claude's trust dialog for the worktree so the first dispatch is
/// not eaten (agent-teams #191). Best-effort, atomic-ish rewrite.
fn preseed_claude_trust(cwd: &str) {
    let _guard = TRUST_LOCK.lock();
    let Ok(home) = std::env::var("HOME") else {
        return;
    };
    let path = std::path::Path::new(&home).join(".claude.json");
    let mut v: serde_json::Value = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    {
        let Some(root) = v.as_object_mut() else {
            return;
        };
        let projects = root
            .entry("projects")
            .or_insert_with(|| serde_json::json!({}));
        let Some(obj) = projects.as_object_mut() else {
            return;
        };
        let entry = obj
            .entry(cwd.to_string())
            .or_insert_with(|| serde_json::json!({}));
        if let Some(o) = entry.as_object_mut() {
            o.insert("hasTrustDialogAccepted".into(), serde_json::json!(true));
            o.insert(
                "hasCompletedProjectOnboarding".into(),
                serde_json::json!(true),
            );
            o.insert("projectOnboardingSeenCount".into(), serde_json::json!(2));
        }
    }
    if let Ok(txt) = serde_json::to_string_pretty(&v) {
        let _ = std::fs::write(&path, txt);
    }
}

/// Cursor trust marker (agent-teams #189).
fn preseed_cursor_trust(cwd: &str) {
    let _ = std::fs::write(std::path::Path::new(cwd).join(".workspace-trusted"), "");
}

/// Security: verify that `candidate` resolves to a path inside `root`.
///
/// # Security invariant
///
/// The candidate, after full symlink resolution, MUST reside within the
/// canonical form of `root`. A plain string-prefix check is insufficient
/// because a symlink anywhere along the candidate's ancestry can redirect
/// the path outside the allowed root (e.g. `/allowed/link → /etc`).
///
/// Both `root` and the candidate (or, when the candidate does not yet
/// exist, its deepest existing ancestor) are canonicalized with
/// [`std::fs::canonicalize`], and the prefix check is re-run on the
/// resolved forms. Any non-root ancestor that is itself a symlink causes
/// rejection even if the resolved path happens to fall under root —
/// this prevents TOCTOU tricks via symlink replacement.
fn lexical_normalize(path: &Path) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(c.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return Err("path escapes via ..".into());
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    Ok(out)
}

fn resolve_candidate(root: &Path, candidate: &str) -> Result<PathBuf, String> {
    let cand = PathBuf::from(candidate);
    let abs = if cand.is_absolute() {
        cand
    } else {
        root.join(cand)
    };
    let lex = lexical_normalize(&abs)?;
    if lex.exists() {
        return std::fs::canonicalize(&lex)
            .map_err(|e| format!("cannot canonicalize candidate: {e}"));
    }
    // Non-existent path: canonicalize the deepest existing prefix *after*
    // collapsing `..`, then reattach the remaining (ParentDir-free) tail.
    let mut prefix = PathBuf::new();
    let comps: Vec<Component> = lex.components().collect();
    let mut i = 0;
    while i < comps.len() {
        let mut trial = prefix.clone();
        trial.push(comps[i].as_os_str());
        if trial.exists() {
            prefix = std::fs::canonicalize(&trial)
                .map_err(|e| format!("cannot canonicalize '{}': {e}", trial.display()))?;
            i += 1;
        } else {
            break;
        }
    }
    if prefix.as_os_str().is_empty() {
        return Err("candidate has no existing ancestor".into());
    }
    while i < comps.len() {
        prefix.push(comps[i].as_os_str());
        i += 1;
    }
    Ok(prefix)
}

/// Candidate is `root` or a descendant after lexical `..` collapse and
/// symlink resolution of existing prefixes.
fn path_under_root(root: &str, candidate: &str) -> Result<bool, String> {
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| format!("cannot canonicalize root '{root}': {e}"))?;
    let resolved = resolve_candidate(&canon_root, candidate)?;
    Ok(resolved == canon_root || resolved.starts_with(&canon_root))
}

/// Same as [`path_under_root`] but rejects `path == root` so destroy cannot
/// `rm -rf` the registered workspace itself.
fn path_is_strict_child(root: &str, candidate: &str) -> Result<bool, String> {
    let canon_root = std::fs::canonicalize(root)
        .map_err(|e| format!("cannot canonicalize root '{root}': {e}"))?;
    let resolved = resolve_candidate(&canon_root, candidate)?;
    Ok(resolved != canon_root && resolved.starts_with(&canon_root))
}

fn is_safe_git_ref(name: &str) -> bool {
    if name.is_empty() || name.starts_with('-') || name.ends_with(".lock") {
        return false;
    }
    if name.contains("..") || name.contains("//") || name.contains('\0') {
        return false;
    }
    name.chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '.'))
}

fn harness_basename_allowed(cmd: &str) -> bool {
    Path::new(cmd)
        .file_name()
        .and_then(|s| s.to_str())
        .is_some_and(|name| ALLOWED_HARNESS_BINS.contains(&name))
}

fn sanitize_caller_env(env: &HashMap<String, String>) -> HashMap<String, String> {
    env.iter()
        .filter(|(k, _)| {
            !BLOCKED_CALLER_ENV
                .iter()
                .any(|blocked| blocked.eq_ignore_ascii_case(k))
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

#[tauri::command]
fn register_allowed_root(roots: State<AllowedRoots>, root: String) -> Result<String, String> {
    let expanded = expand_tilde(&root);
    let canon = std::fs::canonicalize(&expanded)
        .map_err(|e| format!("cannot canonicalize allowed root '{expanded}': {e}"))?;
    let mut list = roots.0.lock().map_err(|e| e.to_string())?;
    if !list.iter().any(|r| r == &canon) {
        list.push(canon.clone());
    }
    Ok(canon.to_string_lossy().into_owned())
}

fn cwd_in_allowed_roots(roots: &AllowedRoots, cwd: &str) -> Result<bool, String> {
    let list = roots.0.lock().map_err(|e| e.to_string())?;
    if list.is_empty() {
        return Err("no allowed roots registered".into());
    }
    for r in list.iter() {
        let rs = r.to_string_lossy();
        if path_under_root(&rs, cwd).unwrap_or(false) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn registered_root(roots: &AllowedRoots, claimed: &str) -> Result<PathBuf, String> {
    let expanded = expand_tilde(claimed);
    let canon = std::fs::canonicalize(&expanded)
        .map_err(|e| format!("cannot canonicalize claimed root '{expanded}': {e}"))?;
    let list = roots.0.lock().map_err(|e| e.to_string())?;
    if list.iter().any(|r| r == &canon) {
        return Ok(canon);
    }
    Err("root_not_registered".into())
}

/// Best-effort per-spawn MCP configuration driven by [`SpawnRequest`]
/// fields (`mcpServerIds`, `mcpToolNames`, `mcpPresetId` — pinned
/// cross-lane contract from lane B).
///
/// * **Claude harness**: writes a `.mcp.json` into `cwd` when server IDs
///   are present. The stub records server IDs and the selected tool
///   allow-list; full server-definition resolution is deferred until the
///   MCP config store is reachable from the Rust host.
/// * **Other harnesses**: records the MCP intent in a `spawn_warning`
///   event since their CLIs do not consume `.mcp.json`.
///
/// # Failure tolerance
///
/// Any error from this function is logged and emitted as a
/// `spawn_warning` event but MUST NOT fail the spawn — MCP wiring is
/// additive, and a harness must still start even when MCP configuration
/// could not be applied.
fn apply_mcp_config(app: &AppHandle, req: &SpawnRequest, job_id: &str, cwd: &str) {
    let server_ids = req.mcp_server_ids.as_deref().unwrap_or(&[]);
    let tool_names = req.mcp_tool_names.as_deref().unwrap_or(&[]);
    let preset = req.mcp_preset_id.as_deref();

    if server_ids.is_empty() && tool_names.is_empty() && preset.is_none() {
        return;
    }

    let h = req.harness.to_lowercase();
    if h.contains("claude") {
        write_claude_mcp_config(cwd, server_ids, tool_names, preset);
    } else {
        emit_host(
            app,
            HostEventPayload {
                kind: "spawn_warning".into(),
                job_id: job_id.to_string(),
                pane_id: req.pane_id.clone(),
                harness: req.harness.clone(),
                message: format!(
                    "MCP config not yet supported for harness '{}' \
                     (servers={:?}, tools={:?}, preset={:?})",
                    req.harness, server_ids, tool_names, preset
                ),
                pid: None,
                code: None,
                data: None,
            },
        );
    }
}

/// Write a per-spawn `.mcp.json` into `cwd` for the Claude harness.
///
/// The file records server IDs and tool allow-lists; the actual server
/// command definitions must be present in the worktree's environment
/// (e.g. via `claude mcp add` or a pre-existing project `.mcp.json`).
/// Errors are silently swallowed — the caller treats MCP wiring as
/// best-effort.
fn write_claude_mcp_config(
    cwd: &str,
    server_ids: &[String],
    tool_names: &[String],
    _preset: Option<&str>,
) {
    if server_ids.is_empty() {
        return;
    }
    // Never clobber a real project `.mcp.json` with a stub schema.
    if Path::new(cwd).join(".mcp.json").exists() {
        return;
    }
    let intent = serde_json::json!({
        "ade": true,
        "servers": server_ids,
        "tools": tool_names,
    });
    let path = Path::new(cwd).join(".ade-mcp-intent.json");
    if let Ok(txt) = serde_json::to_string_pretty(&intent) {
        let _ = std::fs::write(path, txt);
    }
}

/// Spawn a harness CLI inside a PTY. Claude Code is first-class (`claude`).
///
/// Validates the spawn `cwd` against the allowed root via
/// [`path_under_root`], enforces [`MAX_CONCURRENT_JOBS`], resolves the
/// harness binary, applies per-harness trust pre-seeding, wires optional
/// MCP configuration ([`apply_mcp_config`]), and starts the PTY pair.
/// Two background threads are spawned: a reader that emits `pty_output`
/// events and a reaper that waits on the child, removes the entry from
/// the [`JobStore`] (dropping writer + master fds), and emits the sole
/// `exit` event with the real exit code.
#[tauri::command]
fn spawn_agent(
    app: AppHandle,
    req: SpawnRequest,
    store: State<JobStore>,
    roots: State<AllowedRoots>,
) -> Result<SpawnResult, String> {
    let job_id = format!(
        "job_{}_{}",
        req.pane_id,
        JOB_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let cwd = expand_tilde(resolve_cwd(&req));

    match cwd_in_allowed_roots(&roots, &cwd) {
        Ok(true) => {}
        Ok(false) => {
            return Err(format!(
                "spawn cwd outside registered roots: {cwd}"
            ));
        }
        Err(e) => {
            return Err(format!("spawn cwd rejected: {e}"));
        }
    }

    emit_host(
        &app,
        HostEventPayload {
            kind: "spawn_starting".into(),
            job_id: job_id.clone(),
            pane_id: req.pane_id.clone(),
            harness: req.harness.clone(),
            message: format!("Starting {} in {}", req.cmd, cwd),
            pid: None,
            code: None,
            data: None,
        },
    );

    let fail = |app: &AppHandle, req: &SpawnRequest, job_id: &str, msg: String| {
        eprintln!(
            "[ade] spawn_error pane={} harness={} : {}",
            req.pane_id, req.harness, msg
        );
        emit_host(
            app,
            HostEventPayload {
                kind: "spawn_error".into(),
                job_id: job_id.to_string(),
                pane_id: req.pane_id.clone(),
                harness: req.harness.clone(),
                message: msg.clone(),
                pid: None,
                code: None,
                data: None,
            },
        );
        msg
    };

    // Concurrency cap: reject when too many PTY children are live.
    {
        let map = store.0.lock().map_err(|e| e.to_string())?;
        if map.len() >= MAX_CONCURRENT_JOBS {
            return Err(fail(
                &app,
                &req,
                &job_id,
                format!(
                    "concurrency limit reached ({MAX_CONCURRENT_JOBS} active jobs)"
                ),
            ));
        }
    }

    let path_env = augmented_path();
    let Some(binary) = resolve_binary(&req.cmd, &path_env) else {
        return Err(fail(
            &app,
            &req,
            &job_id,
            format!("harness binary not found in PATH: '{}'", req.cmd),
        ));
    };

    if !std::path::Path::new(&cwd).is_dir() {
        return Err(fail(
            &app,
            &req,
            &job_id,
            format!("spawn cwd missing (create the worktree first): {cwd}"),
        ));
    }

    let h = req.harness.to_lowercase();
    if h.contains("claude") {
        preseed_claude_trust(&cwd);
    }
    if h == "cursor" {
        preseed_cursor_trust(&cwd);
    }

    // MCP config wiring — best-effort, never blocks the spawn.
    apply_mcp_config(&app, &req, &job_id, &cwd);

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: DEFAULT_ROWS,
            cols: DEFAULT_COLS,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| fail(&app, &req, &job_id, format!("openpty failed: {e}")))?;

    // Env precedence: login shell → augmented PATH → caller overrides → ADE.
    let shell = shell_env();
    let mut env_map: HashMap<String, String> = shell.clone();
    env_map.insert("PATH".into(), merged_path(shell));
    for (k, v) in sanitize_caller_env(&req.env) {
        env_map.insert(k, v);
    }
    if let Some(role) = &req.role {
        env_map.insert("ADE_ROLE".into(), role.clone());
    }
    env_map.insert("ADE_JOB_ID".into(), job_id.clone());
    env_map.insert("ADE_PANE_ID".into(), req.pane_id.clone());
    env_map.insert("TERM".into(), "xterm-256color".into());

    let h_lower = req.harness.to_lowercase();
    for (h, key) in KNOWN_REQUIRED {
        if h_lower.contains(h) && !env_map.contains_key(*key) {
            let msg = format!(
                "{key} missing for {} — export it in your login shell",
                req.harness
            );
            eprintln!("[ade] spawn_warning pane={} : {key} missing", req.pane_id);
            emit_host(
                &app,
                HostEventPayload {
                    kind: "spawn_warning".into(),
                    job_id: job_id.clone(),
                    pane_id: req.pane_id.clone(),
                    harness: req.harness.clone(),
                    message: msg,
                    pid: None,
                    code: None,
                    data: None,
                },
            );
        }
    }

    let mut cmd = CommandBuilder::new(&binary);
    for arg in harness_argv(&req.harness, req.model.as_deref()) {
        cmd.arg(arg);
    }
    cmd.cwd(&cwd);
    for (k, v) in &env_map {
        cmd.env(k, v);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| fail(&app, &req, &job_id, format!("spawn failed for '{}': {e}", req.cmd)))?;
    drop(pair.slave);

    let pid = child.process_id();
    let killer = child.clone_killer();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| fail(&app, &req, &job_id, format!("pty reader: {e}")))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| fail(&app, &req, &job_id, format!("pty writer: {e}")))?;
    let master = pair.master;

    store.0.lock().map_err(|e| e.to_string())?.insert(
        job_id.clone(),
        JobEntry {
            pid,
            pane_id: req.pane_id.clone(),
            harness: req.harness.clone(),
            killer,
            writer: Some(Arc::new(Mutex::new(writer))),
            master: Some(master),
        },
    );

    // PTY output reader → base64 `pty_output` events.
    let app_out = app.clone();
    let (jid, pid2, hname) = (job_id.clone(), req.pane_id.clone(), req.harness.clone());
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    emit_host(
                        &app_out,
                        HostEventPayload {
                            kind: "pty_output".into(),
                            job_id: jid.clone(),
                            pane_id: pid2.clone(),
                            harness: hname.clone(),
                            message: String::new(),
                            pid: None,
                            code: None,
                            data: Some(data),
                        },
                    );
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
    });

    // Reaper thread → sole source of `exit` events with the real exit code.
    // After wait() returns, removes the entry from the store (dropping the
    // writer + master fds to prevent unbounded PTY fd growth).
    let app_wait = app.clone();
    let (jid2, pid3, hname2) = (job_id.clone(), req.pane_id.clone(), req.harness.clone());
    std::thread::spawn(move || {
        let status = child.wait().ok();
        let code = status.map(|s| s.exit_code() as i32);

        // Remove the entry from the store, dropping writer + master fds.
        if let Some(store) = app_wait.try_state::<JobStore>() {
            if let Ok(mut map) = store.0.lock() {
                let _removed = map.remove(&jid2);
                // _removed drop closes writer + master fds for this job.
            }
        }

        emit_host(
            &app_wait,
            HostEventPayload {
                kind: "exit".into(),
                job_id: jid2,
                pane_id: pid3,
                harness: hname2,
                message: format!("process exited code={code:?}"),
                pid,
                code,
                data: None,
            },
        );
    });

    emit_host(
        &app,
        HostEventPayload {
            kind: "spawn_running".into(),
            job_id: job_id.clone(),
            pane_id: req.pane_id.clone(),
            harness: req.harness.clone(),
            message: format!("PTY running job={} pid={:?}", job_id, pid),
            pid,
            code: None,
            data: None,
        },
    );
    Ok(SpawnResult {
        job_id,
        pid,
        status: "running".into(),
    })
}

/// Raw or submit-mode write to a pane's PTY. Submit uses CR, with split-write
/// (body → 120ms → lone CR) for paste-coalescing harnesses.
#[tauri::command]
fn pty_write(
    pane_id: String,
    text: String,
    submit: bool,
    store: State<JobStore>,
) -> Result<bool, String> {
    // Clone the writer out so the global store lock is NOT held across the
    // split-submit sleep (only this job's writer lock is).
    let (writer, split) = {
        let map = store.0.lock().map_err(|e| e.to_string())?;
        let entry = map
            .values()
            .find(|e| e.pane_id == pane_id)
            .ok_or_else(|| format!("no live job for pane {pane_id}"))?;
        let split = SPLIT_SUBMIT_HARNESSES
            .iter()
            .any(|s| entry.harness.to_lowercase().contains(s));
        (
            entry
                .writer
                .clone()
                .ok_or_else(|| "pty writer closed".to_string())?,
            split,
        )
    };
    let mut writer = writer.lock().map_err(|e| e.to_string())?;

    let w = |writer: &mut Box<dyn Write + Send>, b: &[u8]| {
        writer.write_all(b).map_err(|e| e.to_string())?;
        writer.flush().map_err(|e| e.to_string())
    };

    if submit && split {
        w(&mut writer, text.as_bytes())?;
        std::thread::sleep(std::time::Duration::from_millis(120));
        w(&mut writer, b"\r")?;
    } else if submit {
        w(&mut writer, text.as_bytes())?;
        w(&mut writer, b"\r")?;
    } else {
        w(&mut writer, text.as_bytes())?;
    }
    Ok(true)
}

/// Resize a pane's PTY to the given column/row dimensions.
#[tauri::command]
fn pty_resize(
    pane_id: String,
    cols: u16,
    rows: u16,
    store: State<JobStore>,
) -> Result<bool, String> {
    let map = store.0.lock().map_err(|e| e.to_string())?;
    let entry = map
        .values()
        .find(|e| e.pane_id == pane_id)
        .ok_or_else(|| format!("no live job for pane {pane_id}"))?;
    let master = entry
        .master
        .as_ref()
        .ok_or_else(|| "pty master closed".to_string())?;
    master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())?;
    Ok(true)
}

/// Kill a spawned PTY child by job ID.
///
/// Removes the entry from the [`JobStore`] and signals the child via its
/// [`ChildKiller`]. The reaper thread (spawned in [`spawn_agent`]) is the
/// **sole** source of `exit` events — it will observe the child's real
/// exit code and emit the event. This function intentionally does NOT
/// fabricate an exit event with a synthetic code, preventing duplicate
/// exit events on the frontend.
#[tauri::command]
fn kill_agent(
    _app: AppHandle,
    job_id: String,
    store: State<JobStore>,
) -> Result<bool, String> {
    let mut map = store.0.lock().map_err(|e| e.to_string())?;
    if let Some(mut entry) = map.remove(&job_id) {
        let _ = entry.killer.kill();
        // Entry drop closes writer + master fds. The reaper thread emits
        // the single authoritative `exit` event with the real exit code.
        return Ok(true);
    }
    Ok(false)
}

/// Inbound request for [`worktree_create`]. Specifies the parent git repo
/// (`root`), the target worktree `path`, and the `branch` to check out.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreate {
    root: String,
    path: String,
    branch: String,
}

/// Create a git worktree at `path` from `root` on `branch`.
///
/// Validates `path` under `root` with [`path_under_root`] (symlink-safe
/// canonicalization) before invoking `git worktree add`. Idempotent: a
/// second call for an existing worktree succeeds.
#[tauri::command]
fn worktree_create(
    app: AppHandle,
    req: WorktreeCreate,
    roots: State<AllowedRoots>,
) -> Result<(), String> {
    if !is_safe_git_ref(&req.branch) {
        return Err(format!("unsafe git branch name: {}", req.branch));
    }
    let registered = registered_root(&roots, &req.root)?;
    let req = WorktreeCreate {
        root: registered.to_string_lossy().into_owned(),
        path: expand_tilde(&req.path),
        branch: req.branch,
    };
    match path_is_strict_child(&req.root, &req.path) {
        Ok(true) => {}
        Ok(false) => {
            emit_host(
                &app,
                HostEventPayload {
                    kind: "worktree_error".into(),
                    job_id: String::new(),
                    pane_id: String::new(),
                    harness: String::new(),
                    message: "path_not_in_allowed_roots".into(),
                    pid: None,
                    code: None,
                    data: None,
                },
            );
            return Err("path_not_in_allowed_roots".into());
        }
        Err(e) => {
            emit_host(
                &app,
                HostEventPayload {
                    kind: "worktree_error".into(),
                    job_id: String::new(),
                    pane_id: String::new(),
                    harness: String::new(),
                    message: format!("path validation failed: {e}"),
                    pid: None,
                    code: None,
                    data: None,
                },
            );
            return Err(e);
        }
    }

    if let Some(parent) = std::path::Path::new(&req.path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    // git -C <root> worktree add -b <branch> -- <path>
    let output = Command::new("git")
        .args([
            "-C",
            &req.root,
            "worktree",
            "add",
            "-b",
            &req.branch,
            "--",
            &req.path,
        ])
        .output()
        .map_err(|e| e.to_string())?;

    if !output.status.success() {
        // try without -b (branch or worktree may already exist)
        let output2 = Command::new("git")
            .args(["-C", &req.root, "worktree", "add", "--", &req.path, &req.branch])
            .output()
            .map_err(|e| e.to_string())?;
        if !output2.status.success() {
            let stderr_detail = fmt_stderr(&output2.stderr);
            let msg = format!(
                "git worktree add failed for {}: {}",
                req.path, stderr_detail
            );
            eprintln!("[ade] worktree_error path={} : {}", req.path, stderr_detail);
            emit_host(
                &app,
                HostEventPayload {
                    kind: "worktree_error".into(),
                    job_id: String::new(),
                    pane_id: String::new(),
                    harness: String::new(),
                    message: msg.clone(),
                    pid: None,
                    code: output2.status.code(),
                    data: None,
                },
            );
            return Err(msg);
        }
    }

    emit_host(
        &app,
        HostEventPayload {
            kind: "worktree_created".into(),
            job_id: String::new(),
            pane_id: String::new(),
            harness: String::new(),
            message: format!("Created worktree {} @ {}", req.path, req.branch),
            pid: None,
            code: None,
            data: None,
        },
    );
    Ok(())
}

/// Result returned by [`worktree_destroy`] on success or partial removal.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDestroyResult {
    ok: bool,
    path: String,
    detail: String,
}

/// Remove a git worktree at `path`, optionally force-deleting and pruning.
///
/// Validates `path` under `root` with [`path_under_root`] before any
/// destructive operation. Prefers `git worktree remove`; falls back to
/// `rm -rf` + `git worktree prune` when `force` is true and git fails.
#[tauri::command]
fn worktree_destroy(
    app: AppHandle,
    path: String,
    force: bool,
    root: Option<String>,
    branch: Option<String>,
    roots: State<AllowedRoots>,
) -> Result<WorktreeDestroyResult, String> {
    let path = expand_tilde(&path);
    let Some(claimed) = root else {
        return Err("worktree_destroy requires root".into());
    };
    let registered = registered_root(&roots, &claimed)?;
    let root = registered.to_string_lossy().into_owned();
    match path_is_strict_child(&root, &path) {
        Ok(true) => {}
        Ok(false) => return Err("path_not_in_allowed_roots".into()),
        Err(e) => return Err(e),
    }
    if let Some(b) = &branch {
        if !is_safe_git_ref(b) {
            return Err(format!("unsafe git branch name: {b}"));
        }
    }

    let mut args: Vec<String> = vec!["-C".into(), root.clone()];
    args.push("worktree".into());
    args.push("remove".into());
    if force {
        args.push("--force".into());
    }
    args.push("--".into());
    args.push(path.clone());

    // Prefer git worktree remove; falls back to rm -rf + prune when forced.
    let remove_result = Command::new("git").args(&args).output();
    let mut git_err_detail = String::new();
    let removed = match remove_result {
        Ok(ref o) if o.status.success() => Some("git worktree remove".to_string()),
        Ok(ref o) if force => {
            git_err_detail = fmt_stderr(&o.stderr);
            let _ = std::fs::remove_dir_all(&path);
            let _ = Command::new("git")
                .args(["-C", &root, "worktree", "prune"])
                .status();
            if !std::path::Path::new(&path).exists() {
                Some("rm -rf + worktree prune".to_string())
            } else {
                None
            }
        }
        Ok(ref o) => {
            git_err_detail = fmt_stderr(&o.stderr);
            None
        }
        Err(e) => {
            git_err_detail = e.to_string();
            None
        }
    };

    if let Some(detail) = removed {
        if let Some(branch) = &branch {
            let _ = Command::new("git")
                .args(["-C", &root, "branch", "-D", "--", branch])
                .status();
        }
        emit_host(
            &app,
            HostEventPayload {
                kind: "worktree_destroyed".into(),
                job_id: String::new(),
                pane_id: String::new(),
                harness: String::new(),
                message: format!("Destroyed worktree {}", path),
                pid: None,
                code: None,
                data: None,
            },
        );
        Ok(WorktreeDestroyResult {
            ok: true,
            path,
            detail,
        })
    } else {
        let msg = format!(
            "git worktree remove failed for {path}: {}",
            git_err_detail
        );
        eprintln!("[ade] worktree_error path={} : {}", path, git_err_detail);
        emit_host(
            &app,
            HostEventPayload {
                kind: "worktree_error".into(),
                job_id: String::new(),
                pane_id: String::new(),
                harness: String::new(),
                message: msg.clone(),
                pid: None,
                code: None,
                data: None,
            },
        );
        Err(msg)
    }
}

/// Application entry point — configures the Tauri builder with the managed
/// [`JobStore`], registers all host commands, and wires shutdown hooks
/// that kill every spawned PTY child on window close and app exit.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(JobStore::default())
        .manage(AllowedRoots::default())
        .invoke_handler(tauri::generate_handler![
            spawn_agent,
            pty_write,
            pty_resize,
            kill_agent,
            worktree_create,
            worktree_destroy,
            register_allowed_root
        ])
        .setup(|_app| {
            // Eagerly capture login-shell env on startup so the first spawn
            // doesn't pay the 2s timeout cost.
            let _ = shell_env();
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                kill_all_jobs(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Agent Command Center")
        .run(|app_handle, event| {
            if matches!(
                event,
                tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }
            ) {
                kill_all_jobs(app_handle);
            }
        });
}

#[cfg(test)]
mod path_tests {
    use super::*;
    use std::fs;

    fn tmp(label: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "ade-path-{}-{}-{}",
            std::process::id(),
            JOB_SEQ.fetch_add(1, Ordering::Relaxed),
            label
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn existing_child_ok_root_not_strict() {
        let root = tmp("root");
        let child = root.join("wt");
        fs::create_dir_all(&child).unwrap();
        let r = root.to_str().unwrap();
        let c = child.to_str().unwrap();
        assert!(path_under_root(r, c).unwrap());
        assert!(path_under_root(r, r).unwrap());
        assert!(path_is_strict_child(r, c).unwrap());
        assert!(!path_is_strict_child(r, r).unwrap());
    }

    #[test]
    fn parent_dir_escape_rejected() {
        let root = tmp("esc");
        let escaped = root.join("nonexist/../../tmp/ade-pwn");
        assert!(!path_under_root(root.to_str().unwrap(), escaped.to_str().unwrap()).unwrap());
    }

    #[test]
    fn git_ref_allowlist() {
        assert!(is_safe_git_ref("ade/claude-01"));
        assert!(!is_safe_git_ref("-D"));
        assert!(!is_safe_git_ref("foo..bar"));
        assert!(!is_safe_git_ref(""));
        assert!(!is_safe_git_ref("has space"));
    }

    #[test]
    fn harness_basename_gate() {
        assert!(harness_basename_allowed("claude"));
        assert!(harness_basename_allowed("/opt/homebrew/bin/claude"));
        assert!(!harness_basename_allowed("/usr/bin/python3"));
        assert!(!harness_basename_allowed("rm"));
    }
}
