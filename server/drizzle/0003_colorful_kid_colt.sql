ALTER TABLE "searchOutbox" DROP CONSTRAINT "searchOutbox_kind";--> statement-breakpoint
CREATE INDEX "idx_attachments_taskId" ON "attachments" USING btree ("taskId");--> statement-breakpoint
ALTER TABLE "searchOutbox" ADD CONSTRAINT "searchOutbox_kind" CHECK ("searchOutbox"."kind" IN ('task', 'event', 'attachment'));--> statement-breakpoint
INSERT INTO "searchOutbox" ("kind", "sourceId", "availableAt", "createdAt")
SELECT 'attachment', a."id",
       (extract(epoch from now()) * 1000)::bigint,
       (extract(epoch from now()) * 1000)::bigint
FROM "attachments" a
JOIN "tasks" t ON t."id" = a."taskId"
JOIN "repos" r ON r."id" = t."repoId"
WHERE a."taskId" IS NOT NULL
  AND r."repoType" <> 'systemTest';
