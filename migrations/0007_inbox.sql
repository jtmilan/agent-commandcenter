-- Inbox items and runbooks.
--
-- inbox_items is the operator's triage queue: anything surfaced to the Inbox
-- pane (alerts, failed missions, PRs awaiting review). status drives the UI's
-- "new / acknowledged / resolved" filter.
--
-- runbooks are templated response procedures (restart service, triage alert).
-- runbook_steps are their ordered checklist entries. An inbox item MAY link to
-- the runbook the operator picked to resolve it so the timeline can reconstruct
-- what happened.

create table if not exists runbooks (
  id text not null primary key,
  user_id text not null,
  name text not null,
  description text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create table if not exists runbook_steps (
  id text not null primary key,
  runbook_id text not null references runbooks (id) on delete cascade,
  user_id text not null,
  position integer not null,
  title text not null,
  command text,
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runbook_id, position)
);

create table if not exists inbox_items (
  id text not null primary key,
  user_id text not null,
  kind text not null,
  title text not null,
  body text not null default '',
  status text not null default 'new',
  severity text not null default 'info',
  source text,
  runbook_id text references runbooks (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists runbooks_user_id_idx on runbooks (user_id);
create index if not exists runbook_steps_user_id_idx on runbook_steps (user_id);
create index if not exists runbook_steps_runbook_id_idx on runbook_steps (runbook_id);
create index if not exists inbox_items_user_id_idx on inbox_items (user_id);
create index if not exists inbox_items_status_idx on inbox_items (status);
