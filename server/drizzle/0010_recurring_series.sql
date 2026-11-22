ALTER TABLE "tasks" ADD COLUMN "recurringSeriesId" integer;--> statement-breakpoint
CREATE INDEX "idx_tasks_recurringSeriesId_id" ON "tasks" USING btree ("recurringSeriesId","id") WHERE "tasks"."recurringSeriesId" IS NOT NULL;--> statement-breakpoint
-- 回填存量重复任务系列：系列 ID = 该系列第一个实例的任务 ID。
-- 链指针取“继任实例创建时写入的系统 tasks_linked 反向指针”：关闭滚动和替代重复任务
-- 会写 authorType=system 的 tasks_linked；@任务 写的反链用评论作者，不会误判。
WITH RECURSIVE "pred" AS (
  SELECT l."taskId" AS "taskId", l."relatedTaskId" AS "predId"
  FROM "taskEvents" l
  WHERE l."type" = 'tasks_linked'
    AND l."authorType" = 'system'
    AND l."relatedTaskId" < l."taskId"
),
"walk" AS (
  SELECT p."taskId", p."predId" AS "currentId", p."predId" AS "rootId",
         ARRAY[p."taskId", p."predId"] AS "path", 1 AS "depth"
  FROM "pred" p
  UNION ALL
  SELECT w."taskId", p."predId", p."predId",
         w."path" || p."predId", w."depth" + 1
  FROM "walk" w
  JOIN "pred" p ON p."taskId" = w."currentId"
  WHERE w."depth" < 1000 AND NOT (p."predId" = ANY(w."path"))
),
"chain" AS (
  SELECT DISTINCT ON ("taskId") "taskId", "rootId"
  FROM "walk"
  ORDER BY "taskId", "depth" DESC
),
"members" AS (
  SELECT "taskId", "rootId" FROM "chain"
  UNION
  SELECT DISTINCT "rootId", "rootId" FROM "chain"
)
UPDATE "tasks" t
SET "recurringSeriesId" = m."rootId"
FROM "members" m
WHERE t."id" = m."taskId";--> statement-breakpoint
-- 其余仍有重复配置的实例（单实例系列）回填自身 ID；普通任务保持 NULL。
UPDATE "tasks"
SET "recurringSeriesId" = "id"
WHERE "recurringSeriesId" IS NULL
  AND ("recurrenceRule" IS NOT NULL OR "isRecurring" = true);
