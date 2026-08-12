-- Missions, mission steps, and inter-agent handoffs.
--
-- A mission is a user-authored goal decomposed into ordered steps, each owned
-- by a pane/agent. handoffs record the structured summary an agent produces
-- when passing work to the next step — the payload the Timeline renders as the
-- "hand-off" event and the next agent reads as its initial context.

create table if not exists missions (
  id text not null primary key,
  user_id text not null,
  workspace_id text not null,
  title text not null,
  summary text not null default '',
  status text not null default 'planned',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists mission_steps (
  id text not null primary key,
  mission_id text not null references missions (id) on delete cascade,
  user_id text not null,
  position integer not null,
  title text not null,
  status text not null default 'pending',
  assignee_pane_id text,
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (mission_id, position)
);

create table if not exists handoffs (
  id text not null primary key,
  user_id text not null,
  mission_id text references missions (id) on delete cascade,
  from_step_id text references mission_steps (id) on delete set null,
  to_step_id text references mission_steps (id) on delete set null,
  from_pane_id text not null,
  to_pane_id text,
  summary text not null default '',
  payload jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists missions_user_id_idx on missions (user_id);
create index if not exists mission_steps_user_id_idx on mission_steps (user_id);
create index if not exists mission_steps_mission_id_idx on mission_steps (mission_id);
create index if not exists handoffs_user_id_idx on handoffs (user_id);
create index if not exists handoffs_mission_id_idx on handoffs (mission_id);
