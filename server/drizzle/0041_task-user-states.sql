ALTER TABLE "taskReadStates" RENAME TO "taskUserStates";--> statement-breakpoint
ALTER INDEX "idx_taskReadStates_user_task" RENAME TO "idx_taskUserStates_user_task";--> statement-breakpoint
ALTER INDEX "taskReadStates_pkey" RENAME TO "taskUserStates_pkey";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "createdByUserId" integer;--> statement-breakpoint
ALTER TABLE "taskUserStates" ADD COLUMN "pinnedAt" bigint;--> statement-breakpoint
ALTER TABLE "taskUserStates" ADD COLUMN "watching" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "taskUserStates" ADD COLUMN "lastMentionEventId" integer;
