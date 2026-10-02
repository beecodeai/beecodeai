ALTER TABLE "attachments" DROP CONSTRAINT "attachments_temporary_credential_has_task";--> statement-breakpoint
ALTER TABLE "attachments" DROP CONSTRAINT "attachments_deleted_content_is_temporary_credential";--> statement-breakpoint
ALTER TABLE "credentials" DROP CONSTRAINT "credentials_owner_exactly_one";--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "taskId" integer;--> statement-breakpoint
CREATE INDEX "idx_credentials_createdByUserId" ON "credentials" USING btree ("createdByUserId");--> statement-breakpoint
CREATE INDEX "idx_credentials_taskId" ON "credentials" USING btree ("taskId");--> statement-breakpoint
ALTER TABLE "attachments" DROP COLUMN "isTemporaryCredential";--> statement-breakpoint
ALTER TABLE "attachments" DROP COLUMN "contentDeletedAt";--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "credentials_owner_exactly_one" CHECK (("credentials"."ownerUserId" IS NOT NULL)::int + ("credentials"."repoId" IS NOT NULL)::int + ("credentials"."taskId" IS NOT NULL)::int = 1);