-- Agent sessions and the per-pane event timeline.
--
-- agent_sessions tracks a spawned agent's lifecycle (spawn -> working -> exit).
-- timeline_events is the append-only log the Timeline pane renders: status
-- transitions, tool calls, handoffs, failures. Events are insert-only; the UI
-- polls or subscribes to new rows.
--
-- FK to panes is omitted on purpose — a session can outlive the pane that
-- spawned it (background reaps, post-mortem timelines) and panes are frequently
-- deleted on close. We keep pane_id as plain text so orphan rows remain legible.

create table if not exists agent_sessions (
  id text not null primary key,
  user_id text not null,
  pane_id text not null,
  workspace_id text not null,
  harness text not null,
  branch text not null default '',
  spawned_at timestamptz not null default now(),
  exited_at timestamptz,
  exit_code integer,
  metadata jsonb not null default '{}'
);

create table if not exists timeline_events (
  id bigserial primary key,
  user_id text not null,
  session_id text not null references agent_sessions (id) on delete cascade,
  pane_id text not null,
  kind text not null,
  payload jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists agent_sessions_user_id_idx on agent_sessions (user_id);
create index if not exists agent_sessions_pane_id_idx on agent_sessions (pane_id);
create index if not exists timeline_events_user_id_idx on timeline_events (user_id);
create index if not exists timeline_events_session_id_idx on timeline_events (session_id);
create index if not exists timeline_events_pane_id_idx on timeline_events (pane_id);
