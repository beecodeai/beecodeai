UPDATE "tasks" AS "task"
SET "workflowStage" = 'developing'
WHERE "task"."status" = 'open'
  AND "task"."isRecurring" = true
  AND "task"."workflowStage" = 'discussing'
  AND NOT EXISTS (
    SELECT 1
    FROM "taskEvents" AS "event"
    WHERE "event"."taskId" = "task"."id"
      AND "event"."type" = 'workflow_action'
  );
