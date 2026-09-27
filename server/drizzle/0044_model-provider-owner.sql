ALTER TABLE "modelProviders" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
--> 存量回填：归 bootstrap 超管（0035 已把最早 active 用户设为 isSuperAdmin）。
--> 无 active 超管时子查询为 NULL，下方 SET NOT NULL 会失败并整事务回滚 —— 有意的 fail loud。
UPDATE "modelProviders" SET "ownerUserId" = (
  SELECT "id" FROM "users" WHERE "isSuperAdmin" = true AND "status" = 'active' ORDER BY "id" LIMIT 1
);--> statement-breakpoint
DROP INDEX "idx_modelProviders_active_name";--> statement-breakpoint
ALTER TABLE "modelProviders" ALTER COLUMN "ownerUserId" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_modelProviders_ownerUserId" ON "modelProviders" USING btree ("ownerUserId");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_modelProviders_owner_name" ON "modelProviders" USING btree ("ownerUserId",lower("name")) WHERE "modelProviders"."deletedAt" IS NULL;
