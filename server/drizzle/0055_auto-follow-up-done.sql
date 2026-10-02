UPDATE "tasks" SET "autoFollowUpEnabled" = false
WHERE "autoFollowUpEnabled" = true
  AND ("status" = 'closed' OR "workflowStage" = 'done');
