CREATE TABLE computers (
 id TEXT PRIMARY KEY, display_name TEXT NOT NULL, daemon_endpoint TEXT,
 deleted_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 CHECK(deleted_at IS NULL OR deleted_at >= created_at)
);
CREATE TABLE model_providers (
 id TEXT PRIMARY KEY, env TEXT NOT NULL DEFAULT '{}', "order" INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CHECK(json_valid(env))
);
CREATE TABLE credentials (
 id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
 instructions TEXT NOT NULL DEFAULT '', env_text TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE credential_files (
 id INTEGER PRIMARY KEY AUTOINCREMENT, credential_id TEXT NOT NULL REFERENCES credentials(id),
 name TEXT NOT NULL, content TEXT NOT NULL, content_encoding TEXT NOT NULL CHECK(content_encoding IN ('utf8','base64')),
 size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 UNIQUE(credential_id,name)
);
CREATE INDEX idx_credential_files_credential_id ON credential_files(credential_id);
CREATE TABLE agents (
 id TEXT PRIMARY KEY, computer_id TEXT NOT NULL REFERENCES computers(id), display_name TEXT NOT NULL DEFAULT '',
 description TEXT NOT NULL DEFAULT '', provider_id TEXT REFERENCES model_providers(id),
 runtime_type TEXT NOT NULL CHECK(runtime_type IN ('claude','codex','opencode','codebuddy','goose','mimocode','qwencode','kimicode','pi','external')),
 builtin_model TEXT NOT NULL DEFAULT '', message_delivery_script TEXT, "order" INTEGER,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_agents_computer_id ON agents(computer_id);
CREATE TABLE agent_memories (
 id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL REFERENCES agents(id), content TEXT NOT NULL,
 maintained_by TEXT NOT NULL CHECK(maintained_by IN ('human','agent')), created_task_id TEXT,
 last_used_task_id TEXT, last_activated_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL, deleted_at INTEGER
);
CREATE INDEX idx_agent_memories_agent_id ON agent_memories(agent_id);
CREATE TABLE repos (
 id TEXT PRIMARY KEY, repo_type TEXT NOT NULL CHECK(repo_type IN ('git','local_path')),
 computer_id TEXT REFERENCES computers(id), git_url TEXT, branch TEXT, local_path TEXT, description TEXT,
 subdirectory TEXT, allow_init_script INTEGER NOT NULL DEFAULT 0 CHECK(allow_init_script IN (0,1)),
 init_sh TEXT, workdir_cache_json TEXT, credential_ids TEXT NOT NULL DEFAULT '[]',
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 CHECK(json_valid(credential_ids) AND json_type(credential_ids)='array'),
 CHECK((repo_type='git' AND computer_id IS NULL AND local_path IS NULL AND git_url IS NOT NULL)
    OR (repo_type='local_path' AND computer_id IS NOT NULL AND local_path IS NOT NULL AND git_url IS NULL))
);
CREATE TABLE tasks (
 id TEXT PRIMARY KEY, num INTEGER NOT NULL, repo_id TEXT NOT NULL REFERENCES repos(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')),
 agent_ids TEXT NOT NULL DEFAULT '[]', paused_agent_ids TEXT NOT NULL DEFAULT '[]', executor_agent_id TEXT,
 reviewer_agent_id TEXT, last_event_id INTEGER, related_ids TEXT NOT NULL DEFAULT '[]',
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER,
 is_recurring INTEGER NOT NULL DEFAULT 0 CHECK(is_recurring IN (0,1)), recurrence_rule TEXT, dtstart INTEGER,
 last_triggered_at INTEGER, recurring_agent_ids TEXT NOT NULL DEFAULT '[]', next_run_at INTEGER,
 workflow_stage TEXT NOT NULL DEFAULT 'discussing' CHECK(workflow_stage IN ('discussing','proposed','developing','reviewing','acceptance','done')),
 privileged_mode INTEGER NOT NULL DEFAULT 0 CHECK(privileged_mode IN (0,1)), credential_ids TEXT NOT NULL DEFAULT '[]',
 referenced_repo_ids TEXT NOT NULL DEFAULT '[]', auto_follow_up_enabled INTEGER NOT NULL DEFAULT 0 CHECK(auto_follow_up_enabled IN (0,1)),
 auto_follow_up_last_activity_at INTEGER,
 UNIQUE(repo_id,num),
 CHECK(json_valid(agent_ids) AND json_type(agent_ids)='array'),
 CHECK(json_valid(paused_agent_ids) AND json_type(paused_agent_ids)='array'),
 CHECK(json_valid(related_ids) AND json_type(related_ids)='array'),
 CHECK(json_valid(recurring_agent_ids) AND json_type(recurring_agent_ids)='array'),
 CHECK(json_valid(credential_ids) AND json_type(credential_ids)='array'),
 CHECK(json_valid(referenced_repo_ids) AND json_type(referenced_repo_ids)='array'),
 CHECK((status='open' AND closed_at IS NULL) OR (status='closed' AND closed_at IS NOT NULL))
);
CREATE TABLE task_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES tasks(id),
 type TEXT NOT NULL CHECK(type IN ('task_created','agents_updated','task_closed','task_reopened','comment','tasks_linked','workflow_action','task_triggered')),
 author_id TEXT, author_type TEXT NOT NULL CHECK(author_type IN ('human','agent','system')),
 author_task_id TEXT, created_at INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE INDEX idx_task_events_task_id_id ON task_events(task_id,id);
CREATE TABLE sessions (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), agent_id TEXT NOT NULL REFERENCES agents(id),
 computer_id TEXT NOT NULL REFERENCES computers(id), desired_state TEXT NOT NULL CHECK(desired_state IN ('active','ended')),
 desired_reason TEXT CHECK(desired_reason IN ('task_lifecycle','agent_paused','close','abandon','computer_deleted')),
 last_status TEXT CHECK(last_status IN ('not_running','preparing','idle','turn_running','ended','failed')),
 last_status_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, desired_ended_at INTEGER,
 CHECK((desired_state='active' AND desired_reason IS NULL AND desired_ended_at IS NULL)
    OR (desired_state='ended' AND desired_reason IS NOT NULL AND desired_ended_at IS NOT NULL)),
 CHECK((last_status IS NULL AND last_status_at IS NULL) OR (last_status IS NOT NULL AND last_status_at IS NOT NULL))
);
CREATE UNIQUE INDEX idx_sessions_active_task_agent ON sessions(task_id,agent_id) WHERE desired_state='active';
CREATE INDEX idx_sessions_computer_id ON sessions(computer_id);
CREATE TABLE attachments (
 id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), owner_kind TEXT NOT NULL CHECK(owner_kind IN ('task','comment')),
 owner_id TEXT NOT NULL, filename TEXT NOT NULL, media_type TEXT NOT NULL, size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
 content_ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('uploading','ready','failed')),
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE collections (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repo_ids TEXT NOT NULL DEFAULT '[]', "order" INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, CHECK(json_valid(repo_ids) AND json_type(repo_ids)='array')
);
CREATE TABLE pull_requests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, canonical_url TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
 host TEXT NOT NULL, repository_path TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL,
 state TEXT NOT NULL, author TEXT, is_draft INTEGER NOT NULL CHECK(is_draft IN (0,1)), head_label TEXT NOT NULL,
 base_label TEXT NOT NULL, merge_state TEXT NOT NULL, platform_updated_at INTEGER NOT NULL,
 created_at INTEGER NOT NULL, last_refreshed_at INTEGER NOT NULL
);
CREATE TRIGGER agents_identity_immutable BEFORE UPDATE OF id,computer_id,runtime_type ON agents
BEGIN SELECT RAISE(ABORT,'agent identity is immutable'); END;
CREATE TRIGGER repos_identity_immutable BEFORE UPDATE OF id,repo_type,computer_id,local_path ON repos
BEGIN SELECT RAISE(ABORT,'repo identity is immutable'); END;
CREATE TRIGGER sessions_identity_immutable BEFORE UPDATE OF id,task_id,agent_id,computer_id,created_at ON sessions
BEGIN SELECT RAISE(ABORT,'session identity is immutable'); END;
CREATE TRIGGER computers_deleted_at_immutable BEFORE UPDATE OF deleted_at ON computers
WHEN OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL
BEGIN SELECT RAISE(ABORT,'computer deletion is irreversible'); END;
