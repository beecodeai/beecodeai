CREATE TABLE computers (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0), daemonEndpoint TEXT,
 deletedAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 CHECK(deletedAt IS NULL OR deletedAt >= createdAt)
);
CREATE UNIQUE INDEX idx_computers_name ON computers(name);
CREATE TABLE modelProviders (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0), env TEXT NOT NULL DEFAULT '{}', "order" INTEGER,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, CHECK(json_valid(env))
);
CREATE UNIQUE INDEX idx_modelProviders_name ON modelProviders(name);
CREATE TABLE credentials (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0), description TEXT NOT NULL DEFAULT '',
 instructions TEXT NOT NULL DEFAULT '', envText TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_credentials_name ON credentials(name);
CREATE TABLE credentialFiles (
 id INTEGER PRIMARY KEY AUTOINCREMENT, credentialId INTEGER NOT NULL REFERENCES credentials(id),
 name TEXT NOT NULL, content TEXT NOT NULL, contentEncoding TEXT NOT NULL CHECK(contentEncoding IN ('utf8','base64')),
 sizeBytes INTEGER NOT NULL CHECK(sizeBytes >= 0), createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 UNIQUE(credentialId,name)
);
CREATE INDEX idx_credentialFiles_credentialId ON credentialFiles(credentialId);
CREATE TABLE agents (
 id INTEGER PRIMARY KEY AUTOINCREMENT, computerId INTEGER NOT NULL REFERENCES computers(id), name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0),
 description TEXT NOT NULL DEFAULT '', providerId INTEGER REFERENCES modelProviders(id),
 runtimeType TEXT NOT NULL CHECK(runtimeType IN ('claude','codex','opencode','codebuddy','goose','mimocode','qwencode','kimicode','pi')),
 builtinModel TEXT NOT NULL DEFAULT '', "order" INTEGER,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_agents_name ON agents(name);
CREATE INDEX idx_agents_computerId ON agents(computerId);
CREATE TABLE repos (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0), repoType TEXT NOT NULL CHECK(repoType IN ('git','local_path','systemTest')),
 computerId INTEGER REFERENCES computers(id), gitUrl TEXT, branch TEXT, localPath TEXT, description TEXT,
 subdirectory TEXT, allowInitScript INTEGER NOT NULL DEFAULT 0 CHECK(allowInitScript IN (0,1)),
 initSh TEXT, workdirCacheJson TEXT, credentialIds TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 CHECK(json_valid(credentialIds) AND json_type(credentialIds)='array'),
 CHECK((repoType='git' AND localPath IS NULL)
    OR (repoType='local_path' AND computerId IS NOT NULL AND localPath IS NOT NULL AND gitUrl IS NULL)
    OR (repoType='systemTest' AND computerId IS NULL AND localPath IS NULL AND gitUrl IS NULL))
);
CREATE UNIQUE INDEX idx_repos_name ON repos(name);
CREATE UNIQUE INDEX idx_repos_systemTest ON repos(repoType) WHERE repoType='systemTest';
CREATE TABLE memories (
 id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL CHECK(scope IN ('agent','repo')),
 agentId INTEGER, repoId INTEGER, content TEXT NOT NULL,
 maintainedBy TEXT NOT NULL CHECK(maintainedBy IN ('human','agent')), createdTaskId INTEGER,
 createdAgentId INTEGER, lastUsedTaskId INTEGER, usedTaskCount INTEGER NOT NULL DEFAULT 0 CHECK(usedTaskCount >= 0),
 lastActivatedAt INTEGER NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, deletedAt INTEGER,
 CHECK((agentId IS NULL) <> (repoId IS NULL))
);
CREATE INDEX idx_memories_agentId ON memories(agentId);
CREATE INDEX idx_memories_repoId ON memories(repoId);
CREATE TABLE memoryReinforces (
 memoryId INTEGER NOT NULL, taskId INTEGER NOT NULL, createdAt INTEGER NOT NULL,
 PRIMARY KEY(memoryId,taskId)
);
CREATE TABLE tasks (
 id INTEGER PRIMARY KEY AUTOINCREMENT, repoId INTEGER NOT NULL REFERENCES repos(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')),
 agentIds TEXT NOT NULL DEFAULT '[]', pausedAgentIds TEXT NOT NULL DEFAULT '[]', executorAgentId INTEGER,
 reviewerAgentId INTEGER, lastEventId INTEGER, relatedIds TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, closedAt INTEGER,
 isRecurring INTEGER NOT NULL DEFAULT 0 CHECK(isRecurring IN (0,1)), recurrenceRule TEXT, dtstart INTEGER,
 lastTriggeredAt INTEGER, recurringAgentIds TEXT NOT NULL DEFAULT '[]', nextRunAt INTEGER,
 workflowStage TEXT NOT NULL DEFAULT 'discussing' CHECK(workflowStage IN ('discussing','proposed','developing','reviewing','acceptance','done')),
 privilegedMode INTEGER NOT NULL DEFAULT 0 CHECK(privilegedMode IN (0,1)), credentialIds TEXT NOT NULL DEFAULT '[]',
 referencedRepoIds TEXT NOT NULL DEFAULT '[]', autoFollowUpEnabled INTEGER NOT NULL DEFAULT 0 CHECK(autoFollowUpEnabled IN (0,1)),
 autoFollowUpLastActivityAt INTEGER,
 CHECK(json_valid(agentIds) AND json_type(agentIds)='array'),
 CHECK(json_valid(pausedAgentIds) AND json_type(pausedAgentIds)='array'),
 CHECK(json_valid(relatedIds) AND json_type(relatedIds)='array'),
 CHECK(json_valid(recurringAgentIds) AND json_type(recurringAgentIds)='array'),
 CHECK(json_valid(credentialIds) AND json_type(credentialIds)='array'),
 CHECK(json_valid(referencedRepoIds) AND json_type(referencedRepoIds)='array'),
 CHECK((status='open' AND closedAt IS NULL) OR (status='closed' AND closedAt IS NOT NULL))
);
CREATE TABLE taskEvents (
 id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER NOT NULL REFERENCES tasks(id),
 type TEXT NOT NULL CHECK(type IN ('task_created','agents_updated','task_closed','task_reopened','comment','auto_follow_up','pull_request_merged','tasks_linked','workflow_action','task_triggered')),
 authorId INTEGER, authorType TEXT NOT NULL CHECK(authorType IN ('human','agent','system')),
 authorTaskId INTEGER, createdAt INTEGER NOT NULL, content TEXT, agentChanges TEXT, relatedTaskId INTEGER,
 workflowAction TEXT, oldStage TEXT, newStage TEXT
);
CREATE INDEX idx_taskEvents_taskId_id ON taskEvents(taskId,id);
CREATE TABLE sessions (
 id INTEGER PRIMARY KEY AUTOINCREMENT, taskId INTEGER NOT NULL REFERENCES tasks(id), agentId INTEGER NOT NULL REFERENCES agents(id),
 computerId INTEGER NOT NULL REFERENCES computers(id), desiredState TEXT NOT NULL CHECK(desiredState IN ('active','ended')),
 desiredReason TEXT CHECK(desiredReason IN ('task_lifecycle','agent_paused','close','abandon','computer_deleted')),
 lastStatus TEXT CHECK(lastStatus IN ('not_running','preparing','idle','turn_running','ended','failed')),
 lastStatusAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, desiredEndedAt INTEGER,
 CHECK((desiredState='active' AND desiredReason IS NULL AND desiredEndedAt IS NULL)
    OR (desiredState='ended' AND desiredReason IS NOT NULL AND desiredEndedAt IS NOT NULL)),
 CHECK((lastStatus IS NULL AND lastStatusAt IS NULL) OR (lastStatus IS NOT NULL AND lastStatusAt IS NOT NULL))
);
CREATE UNIQUE INDEX idx_sessions_active_task_agent ON sessions(taskId,agentId) WHERE desiredState='active';
CREATE INDEX idx_sessions_computerId ON sessions(computerId);
CREATE TABLE attachments (
 id TEXT PRIMARY KEY, taskId INTEGER, filename TEXT NOT NULL, extension TEXT NOT NULL,
 mediaType TEXT NOT NULL, sizeBytes INTEGER NOT NULL CHECK(sizeBytes >= 0), createdAt INTEGER NOT NULL
);
CREATE TABLE collections (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE CHECK(length(trim(name)) > 0), repoIds TEXT NOT NULL DEFAULT '[]', "order" INTEGER NOT NULL DEFAULT 0,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, CHECK(json_valid(repoIds) AND json_type(repoIds)='array')
);
CREATE UNIQUE INDEX idx_collections_name ON collections(name);
CREATE TABLE pullRequests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, canonicalUrl TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
 host TEXT NOT NULL, repositoryPath TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL,
 state TEXT NOT NULL, author TEXT, isDraft INTEGER NOT NULL CHECK(isDraft IN (0,1)), headLabel TEXT NOT NULL,
 baseLabel TEXT NOT NULL, mergeState TEXT NOT NULL, platformUpdatedAt INTEGER NOT NULL,
 createdAt INTEGER NOT NULL, lastRefreshedAt INTEGER NOT NULL
);
CREATE TRIGGER agents_identity_immutable BEFORE UPDATE OF id,computerId,runtimeType ON agents
BEGIN SELECT RAISE(ABORT,'agent identity is immutable'); END;
CREATE TRIGGER repos_identity_immutable BEFORE UPDATE OF id,computerId ON repos
BEGIN SELECT RAISE(ABORT,'repo identity is immutable'); END;
CREATE TRIGGER sessions_identity_immutable BEFORE UPDATE OF id,taskId,agentId,computerId,createdAt ON sessions
BEGIN SELECT RAISE(ABORT,'session identity is immutable'); END;
CREATE TRIGGER computers_deletedAt_immutable BEFORE UPDATE OF deletedAt ON computers
WHEN OLD.deletedAt IS NOT NULL OR NEW.deletedAt IS NULL
BEGIN SELECT RAISE(ABORT,'computer deletion is irreversible'); END;
