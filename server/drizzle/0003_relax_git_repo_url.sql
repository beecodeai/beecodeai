-- 放宽 git repo 的 gitUrl 约束：v5 历史数据存在无 remote 的 git repo（如归档用 'tmp'），
-- 其上挂有历史任务，必须完整导入。业务层创建 repo 仍要求 gitUrl，仅 DB 约束放宽。
-- SQLite 不能修改表 CHECK，重建 repos 表并迁移数据、恢复身份不可变触发器。
CREATE TABLE repos_v3 (
 id TEXT PRIMARY KEY, repoType TEXT NOT NULL CHECK(repoType IN ('git','local_path','systemTest')),
 computerId TEXT REFERENCES computers(id), gitUrl TEXT, branch TEXT, localPath TEXT, description TEXT,
 subdirectory TEXT, allowInitScript INTEGER NOT NULL DEFAULT 0 CHECK(allowInitScript IN (0,1)),
 initSh TEXT, workdirCacheJson TEXT, credentialIds TEXT NOT NULL DEFAULT '[]',
 createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
 CHECK(json_valid(credentialIds) AND json_type(credentialIds)='array'),
 CHECK((repoType='git' AND localPath IS NULL)
    OR (repoType='local_path' AND computerId IS NOT NULL AND localPath IS NOT NULL AND gitUrl IS NULL)
    OR (repoType='systemTest' AND computerId IS NULL AND localPath IS NULL AND gitUrl IS NULL))
);
INSERT INTO repos_v3 SELECT * FROM repos;
DROP TABLE repos;
ALTER TABLE repos_v3 RENAME TO repos;
CREATE TRIGGER repos_identity_immutable BEFORE UPDATE OF id,computerId ON repos
BEGIN SELECT RAISE(ABORT,'repo identity is immutable'); END;
