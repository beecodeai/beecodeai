ALTER TABLE "tasks" ADD COLUMN "parentTaskId" integer;--> statement-breakpoint
CREATE INDEX "idx_tasks_parentTaskId" ON "tasks" USING btree ("parentTaskId");