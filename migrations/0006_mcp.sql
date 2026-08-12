-- MCP server presets and per-user server configurations.
--
-- mcp_presets are named bundles of MCP servers (e.g. "Research", "Frontend")
-- that the wizard's MCP picker offers. mcp_server_configs stores a user's
-- per-server overrides (command, args, env) — the rows the MCP Control Center
-- edits. A preset references configs by id via the server_ids array so
-- renaming a config doesn't break the preset.

create table if not exists mcp_server_configs (
  id text not null primary key,
  user_id text not null,
  name text not null,
  command text not null,
  args text[] not null default '{}',
  env jsonb not null default '{}',
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create table if not exists mcp_presets (
  id text not null primary key,
  user_id text not null,
  name text not null,
  description text not null default '',
  server_ids text[] not null default '{}',
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, name)
);

create index if not exists mcp_server_configs_user_id_idx on mcp_server_configs (user_id);
create index if not exists mcp_presets_user_id_idx on mcp_presets (user_id);
