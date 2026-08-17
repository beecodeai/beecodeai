CREATE TABLE memories (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 scope TEXT NOT NULL CHECK(scope IN ('agent','repo')),
 agentId INTEGER,
 repoId INTEGER,
 content TEXT NOT NULL,
 maintainedBy TEXT NOT NULL CHECK(maintainedBy IN ('human','agent')),
 createdTaskId INTEGER,
 createdAgentId INTEGER,
 lastUsedTaskId INTEGER,
 usedTaskCount INTEGER NOT NULL DEFAULT 0 CHECK(usedTaskCount >= 0),
 lastActivatedAt INTEGER NOT NULL,
 createdAt INTEGER NOT NULL,
 updatedAt INTEGER NOT NULL,
 deletedAt INTEGER,
 CHECK((agentId IS NULL) <> (repoId IS NULL))
);
INSERT INTO memories(
 id,scope,agentId,repoId,content,maintainedBy,createdTaskId,createdAgentId,lastUsedTaskId,
 usedTaskCount,lastActivatedAt,createdAt,updatedAt,deletedAt
)
SELECT id,'agent',agentId,NULL,content,maintainedBy,createdTaskId,NULL,lastUsedTaskId,
 0,lastActivatedAt,createdAt,updatedAt,deletedAt
FROM agentMemories;
DROP TABLE agentMemories;
CREATE INDEX idx_memories_agentId ON memories(agentId);
CREATE INDEX idx_memories_repoId ON memories(repoId);
CREATE TABLE memoryReinforces (
 memoryId INTEGER NOT NULL,
 taskId INTEGER NOT NULL,
 createdAt INTEGER NOT NULL,
 PRIMARY KEY(memoryId,taskId)
);
