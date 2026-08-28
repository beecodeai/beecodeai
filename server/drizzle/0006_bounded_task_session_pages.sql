DO $$ BEGIN
  IF to_regclass('public.tasks') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'tasks'
        AND column_name IN ('repoId', 'status', 'updatedAt')
      GROUP BY table_schema, table_name
      HAVING count(*) = 3
    ) THEN
    CREATE INDEX "idx_tasks_status_updated_id" ON "tasks" USING btree ("status","updatedAt","id");
    CREATE INDEX "idx_tasks_repo_status_updated_id" ON "tasks" USING btree ("repoId","status","updatedAt","id");
  END IF;
END $$;--> statement-breakpoint
DO $$ BEGIN
  IF to_regclass('public.sessions') IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'sessions'
        AND column_name IN ('taskId', 'agentId', 'createdAt')
      GROUP BY table_schema, table_name
      HAVING count(*) = 3
    ) THEN
    CREATE INDEX "idx_sessions_task_created_id" ON "sessions" USING btree ("taskId","createdAt","id");
    CREATE INDEX "idx_sessions_task_agent_created_id" ON "sessions" USING btree ("taskId","agentId","createdAt","id");
  END IF;
END $$;
