-- Worktree registry.
--
-- Each row is a git worktree the host has materialized on disk for an agent.
-- status mirrors the host-side lifecycle so the UI can render state without
-- asking the bridge:
--   pending   -> host is creating the worktree
--   ready     -> branch checked out, pane may spawn against it
--   destroying -> host is tearing down (pane close, mission end, manual)
--   failed    -> create/destroy errored; operator must inspect
--
-- path is the absolute on-disk location. Stored (not derived) because Tauri
-- hosts and dev hosts resolve their worktree roots differently.

create table if not exists worktrees (
  id text not null primary key,
  user_id text not null,
  workspace_id text not null,
  branch text not null,
  path text not null,
  status text not null default 'pending',
  pane_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists worktrees_user_id_idx on worktrees (user_id);
create index if not exists worktrees_workspace_id_idx on worktrees (workspace_id);
create index if not exists worktrees_status_idx on worktrees (status);
