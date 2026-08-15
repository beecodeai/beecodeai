/**
 * v5 daemon 数据库的最小 schema（导入涉及的表与列，列名与真实 v5 一致）。
 * 用于 v5-import 测试与本地演练，非完整复刻。
 */
export const V5_SCHEMA = `
CREATE TABLE model_providers (
  id TEXT PRIMARY KEY NOT NULL,
  env TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  "order" INTEGER
);
CREATE TABLE credentials (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT DEFAULT '' NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  instructions TEXT DEFAULT '' NOT NULL,
  env_text TEXT DEFAULT '' NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE credential_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  credential_id TEXT NOT NULL,
  name TEXT NOT NULL,
  content TEXT NOT NULL,
  content_encoding TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE repos (
  id TEXT PRIMARY KEY NOT NULL,
  repo_type TEXT DEFAULT 'git' NOT NULL,
  git_url TEXT,
  branch TEXT DEFAULT 'main',
  description TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  subdirectory TEXT,
  local_path TEXT,
  allow_init_script INTEGER DEFAULT 0 NOT NULL,
  credential_ids TEXT NOT NULL DEFAULT '[]',
  init_sh TEXT,
  workdir_cache_json TEXT
);
CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT DEFAULT '' NOT NULL,
  provider_id TEXT DEFAULT '' NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  runtime_type TEXT DEFAULT 'claude' NOT NULL,
  "order" INTEGER,
  builtin_model TEXT DEFAULT '' NOT NULL,
  message_delivery_script TEXT
);
CREATE TABLE agent_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  agent_id TEXT NOT NULL,
  content TEXT NOT NULL,
  maintained_by TEXT NOT NULL,
  created_task_id TEXT,
  last_used_task_id TEXT,
  last_activated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  num INTEGER NOT NULL,
  repo_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT DEFAULT 'open' NOT NULL,
  agent_ids TEXT DEFAULT '[]' NOT NULL,
  last_event_id INTEGER,
  related_ids TEXT DEFAULT '[]' NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER,
  is_recurring INTEGER DEFAULT 0 NOT NULL,
  recurrence_rule TEXT,
  last_triggered_at INTEGER,
  recurring_agent_ids TEXT DEFAULT '[]' NOT NULL,
  stage TEXT,
  dtstart INTEGER,
  next_run_at INTEGER,
  paused_agent_ids TEXT DEFAULT '[]' NOT NULL,
  description TEXT DEFAULT '' NOT NULL,
  referenced_repo_ids TEXT DEFAULT '[]' NOT NULL,
  workflow_stage TEXT,
  privileged_mode INTEGER DEFAULT 0 NOT NULL,
  credential_ids TEXT NOT NULL DEFAULT '[]',
  executor_agent_id TEXT,
  reviewer_agent_id TEXT,
  auto_follow_up_enabled INTEGER DEFAULT 0 NOT NULL,
  auto_follow_up_last_activity_at INTEGER
);
CREATE TABLE task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  task_id TEXT NOT NULL,
  type TEXT NOT NULL,
  author_id TEXT,
  author_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  content TEXT,
  old_title TEXT,
  new_title TEXT,
  related_task_id TEXT,
  agents_added TEXT,
  agents_removed TEXT,
  old_stage TEXT,
  new_stage TEXT,
  author_task_id TEXT,
  agents_paused TEXT,
  team_members_changes TEXT,
  stage_action TEXT,
  stage_reason TEXT,
  cross_task_message TEXT,
  changes_json TEXT,
  workflow_action TEXT
);
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  workdir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ended_at INTEGER,
  last_consumed_event_id INTEGER DEFAULT 0 NOT NULL,
  runtime_type TEXT DEFAULT 'claude' NOT NULL,
  runtime_session_id TEXT,
  ended_reason TEXT
);
CREATE TABLE collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name TEXT NOT NULL,
  repo_ids TEXT DEFAULT '[]' NOT NULL,
  "order" INTEGER DEFAULT 0 NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE pull_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  canonical_url TEXT NOT NULL,
  platform TEXT NOT NULL,
  host TEXT NOT NULL,
  repository_path TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  author TEXT,
  is_draft INTEGER NOT NULL,
  head_label TEXT NOT NULL,
  base_label TEXT NOT NULL,
  merge_state TEXT NOT NULL,
  platform_updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_refreshed_at INTEGER NOT NULL
);
CREATE TABLE stages (
  id TEXT PRIMARY KEY NOT NULL,
  auto_comment TEXT,
  mentioned_agent_ids TEXT DEFAULT '[]' NOT NULL,
  boss_only INTEGER DEFAULT 0 NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`
