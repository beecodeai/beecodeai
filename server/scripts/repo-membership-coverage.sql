-- 43700 上线前覆盖核对（只读，生产库执行）。
--
-- 目的：去掉 visibleRepoIds 的 internal 分支后，库只对 owner ∪ repoMembers 可见。
-- required = 任务参与者（tasks.ownerUserId / tasks.createdByUserId / taskUserStates.userId）
--          ∪ 该库 agentIds / 任务 agentIds / pausedAgentIds / recurringAgentIds /
--            executorAgentId / reviewerAgentId / sessions.agentId 的 owner（computers.ownerUserId）
-- 若 required 的 uid 不在 { repos.ownerUserId } ∪ repoMembers，则该库去掉 internal 后会立刻失去访问。
--
-- 结果应为空。非空时：把这些 uid 补进 backfill-repo-membership-map.json 的 users 再 --apply。
-- 用法（只读）：psql "$PROD_READONLY_URL" -P pager=off -f server/scripts/repo-membership-coverage.sql
WITH repo_agents AS (
  SELECT r.id AS repo_id,
         ARRAY(
           SELECT DISTINCT a FROM (
             SELECT jsonb_array_elements_text(r."agentIds")::int AS a
             UNION SELECT jsonb_array_elements_text(t."agentIds")::int FROM tasks t WHERE t."repoId" = r.id
             UNION SELECT jsonb_array_elements_text(t."pausedAgentIds")::int FROM tasks t WHERE t."repoId" = r.id
             UNION SELECT jsonb_array_elements_text(t."recurringAgentIds")::int FROM tasks t WHERE t."repoId" = r.id
             UNION SELECT t."executorAgentId" FROM tasks t WHERE t."repoId" = r.id AND t."executorAgentId" IS NOT NULL
             UNION SELECT t."reviewerAgentId" FROM tasks t WHERE t."repoId" = r.id AND t."reviewerAgentId" IS NOT NULL
             UNION SELECT s."agentId" FROM sessions s JOIN tasks t ON t.id = s."taskId" WHERE t."repoId" = r.id
           ) q
         ) AS agent_ids
  FROM repos r
  WHERE r."deletedAt" IS NULL
),
required AS (
  SELECT ra.repo_id, t."ownerUserId" AS uid, 'task-owner' AS src FROM repo_agents ra JOIN tasks t ON t."repoId" = ra.repo_id WHERE t."ownerUserId" IS NOT NULL
  UNION SELECT ra.repo_id, t."createdByUserId", 'task-creator' FROM repo_agents ra JOIN tasks t ON t."repoId" = ra.repo_id WHERE t."createdByUserId" IS NOT NULL
  UNION SELECT ra.repo_id, tus."userId", 'task-follower' FROM repo_agents ra JOIN tasks t ON t."repoId" = ra.repo_id JOIN "taskUserStates" tus ON tus."taskId" = t.id
  UNION SELECT ra.repo_id, c."ownerUserId", 'agent-owner' FROM repo_agents ra CROSS JOIN LATERAL unnest(ra.agent_ids) AS aid JOIN agents a ON a.id = aid JOIN computers c ON c.id = a."computerId" WHERE c."ownerUserId" IS NOT NULL
),
actual AS (
  SELECT r.id AS repo_id, r."ownerUserId" AS uid FROM repos r WHERE r."ownerUserId" IS NOT NULL
  UNION SELECT rm."repoId", rm."userId" FROM "repoMembers" rm
)
SELECT DISTINCT req.repo_id, r.name AS repo_name, req.src, req.uid
FROM required req
JOIN repos r ON r.id = req.repo_id
LEFT JOIN actual ac ON ac.repo_id = req.repo_id AND ac.uid = req.uid
WHERE ac.uid IS NULL
ORDER BY req.repo_id, req.src, req.uid;

-- 可见性档位分布：确认 0048 删列不会丢失 private 值（应全为 internal）。
SELECT visibility, count(*) FROM repos GROUP BY visibility ORDER BY visibility;
