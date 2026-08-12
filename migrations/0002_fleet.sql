-- Fleet state: workspaces, panes, and pane layout snapshots.
--
-- Workspaces group panes by repo/project. Panes are the individual agent shells
-- rendered in the grid. pane_layout captures a user's named grid arrangement so
-- it can be recalled across sessions.
--
-- All tables are user-scoped (user_id TEXT NOT NULL) — every query MUST filter
-- to the authenticated user server-side. JSON columns hold shape-flexible data
-- that the UI owns (owned paths, harness lists, MCP bindings); relational
-- columns hold the fields the server filters and joins on.

create table if not exists workspaces (
  id text not null primary key,
  user_id text not null,
  name text not null,
  path text not null,
  harnesses text[] not null default '{}',
  parent_id text references workspaces (id) on delete set null,
  lane text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists panes (
  id text not null primary key,
  user_id text not null,
  workspace_id text not null references workspaces (id) on delete cascade,
  name text not null,
  harness text not null,
  role text not null default 'builder',
  status text not null default 'idle',
  branch text not null default '',
  worktree text not null default '',
  attention text,
  owned_paths text[] not null default '{}',
  cpu numeric,
  mem_mb numeric,
  last_tool_failure text,
  queue_depth integer not null default 0,
  telemetry text not null default 'no_data',
  git_clean boolean,
  pinned boolean not null default false,
  mcp_server_ids text[] not null default '{}',
  mcp_preset_id text,
  mcp_mode text not null default 'inherit',
  mcp_tool_names text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists pane_layouts (
  id text not null primary key,
  user_id text not null,
  name text not null,
  pane_slots jsonb not null default '[]',
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create index if not exists workspaces_user_id_idx on workspaces (user_id);
create index if not exists panes_user_id_idx on panes (user_id);
create index if not exists panes_workspace_id_idx on panes (workspace_id);
create index if not exists pane_layouts_user_id_idx on pane_layouts (user_id);
