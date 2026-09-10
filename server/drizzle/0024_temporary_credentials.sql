ALTER TABLE "attachments" ADD COLUMN "isTemporaryCredential" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "attachments" ADD COLUMN "contentDeletedAt" bigint;--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_temporary_credential_has_task" CHECK (NOT "isTemporaryCredential" OR "taskId" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_deleted_content_is_temporary_credential" CHECK ("contentDeletedAt" IS NULL OR "isTemporaryCredential");
