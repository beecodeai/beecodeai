CREATE TABLE computers (
 id TEXT PRIMARY KEY, displayName TEXT NOT NULL, daemonEndpoint TEXT,
 deletedAt INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 CHECK(deletedAt IS NULL OR deletedAt >= createdAt)
);
CREATE TABLE modelProviders (
 id TEXT PRIMARY KEY, env TEXT NOT NULL DEFAULT '{}', "order" INTEGER,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, CHECK(json_valid(env))
);
CREATE TABLE credentials (
 id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
 instructions TEXT NOT NULL DEFAULT '', envText TEXT NOT NULL DEFAULT '', createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE credentialFiles (
 id INTEGER PRIMARY KEY AUTOINCREMENT, credentialId TEXT NOT NULL REFERENCES credentials(id),
 name TEXT NOT NULL, content TEXT NOT NULL, contentEncoding TEXT NOT NULL CHECK(contentEncoding IN ('utf8','base64')),
 sizeBytes INTEGER NOT NULL CHECK(sizeBytes >= 0), createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 UNIQUE(credentialId,name)
);
CREATE INDEX idx_credentialFiles_credentialId ON credentialFiles(credentialId);
CREATE TABLE agents (
 id TEXT PRIMARY KEY, computerId TEXT NOT NULL REFERENCES computers(id), displayName TEXT NOT NULL DEFAULT '',
 description TEXT NOT NULL DEFAULT '', providerId TEXT REFERENCES modelProviders(id),
 runtimeType TEXT NOT NULL CHECK(runtimeType IN ('claude','codex','opencode','codebuddy','goose','mimocode','qwencode','kimicode','pi')),
 builtinModel TEXT NOT NULL DEFAULT '', "order" INTEGER,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE INDEX idx_agents_computerId ON agents(computerId);
CREATE TABLE agentMemories (
 id INTEGER PRIMARY KEY AUTOINCREMENT, agentId TEXT NOT NULL REFERENCES agents(id), content TEXT NOT NULL,
 maintainedBy TEXT NOT NULL CHECK(maintainedBy IN ('human','agent')), createdTaskId TEXT,
 lastUsedTaskId TEXT, lastActivatedAt INTEGER NOT NULL, createdAt INTEGER NOT NULL,
 updatedAt INTEGER NOT NULL, deletedAt INTEGER
);
CREATE INDEX idx_agentMemories_agentId ON agentMemories(agentId);
CREATE TABLE repos (
 id TEXT PRIMARY KEY, repoType TEXT NOT NULL CHECK(repoType IN ('git','local_path','systemTest')),
 computerId TEXT REFERENCES computers(id), gitUrl TEXT, branch TEXT, localPath TEXT, description TEXT,
 subdirectory TEXT, allowInitScript INTEGER NOT NULL DEFAULT 0 CHECK(allowInitScript IN (0,1)),
 initSh TEXT, workdirCacheJson TEXT, credentialIds TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 CHECK(json_valid(credentialIds) AND json_type(credentialIds)='array'),
 CHECK((repoType='git' AND computerId IS NULL AND localPath IS NULL AND gitUrl IS NOT NULL)
    OR (repoType='local_path' AND computerId IS NOT NULL AND localPath IS NOT NULL AND gitUrl IS NULL)
    OR (repoType='systemTest' AND computerId IS NULL AND localPath IS NULL AND gitUrl IS NULL))
);
CREATE TABLE tasks (
 id TEXT PRIMARY KEY, num INTEGER NOT NULL, repoId TEXT NOT NULL REFERENCES repos(id), title TEXT NOT NULL,
 description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL CHECK(status IN ('open','closed')),
 agentIds TEXT NOT NULL DEFAULT '[]', pausedAgentIds TEXT NOT NULL DEFAULT '[]', executorAgentId TEXT,
 reviewerAgentId TEXT, lastEventId INTEGER, relatedIds TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, closedAt INTEGER,
 isRecurring INTEGER NOT NULL DEFAULT 0 CHECK(isRecurring IN (0,1)), recurrenceRule TEXT, dtstart INTEGER,
 lastTriggeredAt INTEGER, recurringAgentIds TEXT NOT NULL DEFAULT '[]', nextRunAt INTEGER,
 workflowStage TEXT NOT NULL DEFAULT 'discussing' CHECK(workflowStage IN ('discussing','proposed','developing','reviewing','acceptance','done')),
 privilegedMode INTEGER NOT NULL DEFAULT 0 CHECK(privilegedMode IN (0,1)), credentialIds TEXT NOT NULL DEFAULT '[]',
 referencedRepoIds TEXT NOT NULL DEFAULT '[]', autoFollowUpEnabled INTEGER NOT NULL DEFAULT 0 CHECK(autoFollowUpEnabled IN (0,1)),
 autoFollowUpLastActivityAt INTEGER,
 UNIQUE(repoId,num),
 CHECK(json_valid(agentIds) AND json_type(agentIds)='array'),
 CHECK(json_valid(pausedAgentIds) AND json_type(pausedAgentIds)='array'),
 CHECK(json_valid(relatedIds) AND json_type(relatedIds)='array'),
 CHECK(json_valid(recurringAgentIds) AND json_type(recurringAgentIds)='array'),
 CHECK(json_valid(credentialIds) AND json_type(credentialIds)='array'),
 CHECK(json_valid(referencedRepoIds) AND json_type(referencedRepoIds)='array'),
 CHECK((status='open' AND closedAt IS NULL) OR (status='closed' AND closedAt IS NOT NULL))
);
CREATE TABLE agentSelfTestLocks (agentId TEXT PRIMARY KEY REFERENCES agents(id), taskId TEXT NOT NULL, createdAt INTEGER NOT NULL);
CREATE TABLE taskEvents (
 id INTEGER PRIMARY KEY AUTOINCREMENT, taskId TEXT NOT NULL REFERENCES tasks(id),
 type TEXT NOT NULL CHECK(type IN ('task_created','agents_updated','task_closed','task_reopened','comment','tasks_linked','workflow_action','task_triggered')),
 authorId TEXT, authorType TEXT NOT NULL CHECK(authorType IN ('human','agent','system')),
 authorTaskId TEXT, createdAt INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE INDEX idx_taskEvents_taskId_id ON taskEvents(taskId,id);
CREATE TABLE sessions (
 id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), agentId TEXT NOT NULL REFERENCES agents(id),
 computerId TEXT NOT NULL REFERENCES computers(id), desiredState TEXT NOT NULL CHECK(desiredState IN ('active','ended')),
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
 id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES tasks(id), ownerKind TEXT NOT NULL CHECK(ownerKind IN ('task','comment')),
 ownerId TEXT NOT NULL, filename TEXT NOT NULL, mediaType TEXT NOT NULL, sizeBytes INTEGER NOT NULL CHECK(sizeBytes >= 0),
 contentRef TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('uploading','ready','failed')),
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE collections (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repoIds TEXT NOT NULL DEFAULT '[]', "order" INTEGER NOT NULL DEFAULT 0,
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, CHECK(json_valid(repoIds) AND json_type(repoIds)='array')
);
CREATE TABLE pullRequests (
 id INTEGER PRIMARY KEY AUTOINCREMENT, canonicalUrl TEXT NOT NULL UNIQUE, platform TEXT NOT NULL,
 host TEXT NOT NULL, repositoryPath TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL,
 state TEXT NOT NULL, author TEXT, isDraft INTEGER NOT NULL CHECK(isDraft IN (0,1)), headLabel TEXT NOT NULL,
 baseLabel TEXT NOT NULL, mergeState TEXT NOT NULL, platformUpdatedAt INTEGER NOT NULL,
 createdAt INTEGER NOT NULL, lastRefreshedAt INTEGER NOT NULL
);
CREATE TRIGGER agents_identity_immutable BEFORE UPDATE OF id,computerId,runtimeType ON agents
BEGIN SELECT RAISE(ABORT,'agent identity is immutable'); END;
CREATE TRIGGER repos_identity_immutable BEFORE UPDATE OF id,repoType,computerId,localPath ON repos
BEGIN SELECT RAISE(ABORT,'repo identity is immutable'); END;
CREATE TRIGGER sessions_identity_immutable BEFORE UPDATE OF id,taskId,agentId,computerId,createdAt ON sessions
BEGIN SELECT RAISE(ABORT,'session identity is immutable'); END;
CREATE TRIGGER computers_deletedAt_immutable BEFORE UPDATE OF deletedAt ON computers
WHEN OLD.deletedAt IS NOT NULL OR NEW.deletedAt IS NULL
BEGIN SELECT RAISE(ABORT,'computer deletion is irreversible'); END;
