-- 重复任务继任实例的任务描述（task_created 事件）作者原本写死为 system。
-- 这里按链回溯到真实创建者（用户 / Agent），回填历史事件；系统自建的 Agent 自检任务没有链指针，不在范围内。
--
-- 链指针：继任实例创建后紧接着写入的第一条 tasks_linked 事件指向前一个实例，
-- 与创建事件的 id 相差 2 或 3（线上实测只有这两种偏移，488 条 +2、13 条 +3）。
-- 不用 relatedIds 判定：它会被后来的 @任务 反链追加，不能当链指针。
WITH RECURSIVE "sysCreated" AS (
  SELECT "taskId", "id" AS "creationEventId"
  FROM "taskEvents"
  WHERE "type" = 'task_created' AND "authorType" = 'system'
),
"predecessor" AS (
  SELECT DISTINCT ON (s."taskId") s."taskId", l."relatedTaskId" AS "predTaskId"
  FROM "sysCreated" s
  JOIN "taskEvents" l
    ON l."taskId" = s."taskId"
   AND l."type" = 'tasks_linked'
   AND l."id" > s."creationEventId"
   AND l."id" <= s."creationEventId" + 3
  ORDER BY s."taskId", l."id"
),
"walk" AS (
  SELECT p."taskId", p."predTaskId" AS "currentTaskId",
         ARRAY[p."taskId", p."predTaskId"] AS "path", 1 AS "depth"
  FROM "predecessor" p
  UNION ALL
  SELECT w."taskId", p."predTaskId", w."path" || p."predTaskId", w."depth" + 1
  FROM "walk" w
  JOIN "sysCreated" sc ON sc."taskId" = w."currentTaskId"
  JOIN "predecessor" p ON p."taskId" = w."currentTaskId"
  WHERE NOT (p."predTaskId" = ANY(w."path")) AND w."depth" < 200
),
"creator" AS (
  SELECT DISTINCT ON (w."taskId") w."taskId", e."authorType", e."authorId", e."authorTaskId"
  FROM "walk" w
  JOIN "taskEvents" e ON e."taskId" = w."currentTaskId" AND e."type" = 'task_created'
  WHERE e."authorType" <> 'system'
  ORDER BY w."taskId", w."depth"
)
UPDATE "taskEvents" te
SET "authorType" = c."authorType",
    "authorId" = c."authorId",
    "authorTaskId" = c."authorTaskId"
FROM "creator" c
WHERE te."taskId" = c."taskId"
  AND te."type" = 'task_created'
  AND te."authorType" = 'system';
