ALTER TABLE "memoryPools" ADD COLUMN "ownerUserId" integer;--> statement-breakpoint
--> 存量回填：归 bootstrap 超管（0035 已把最早 active 用户设为 isSuperAdmin）。
--> 有用户但无 active 超管时子查询为 NULL，下方 SET NOT NULL 失败并整事务回滚 —— 有意的 fail loud。
--> 完全无用户的极老实例（0000 规范库带 Agent/池、无账号）用 0 占位，避免 Server 无法启动；
--> 这类池由 backfill-memory-pool-owner 的 --map 人工改派。
UPDATE "memoryPools" SET "ownerUserId" = CASE
  WHEN EXISTS (SELECT 1 FROM "users") THEN (
    SELECT "id" FROM "users" WHERE "isSuperAdmin" = true AND "status" = 'active' ORDER BY "id" LIMIT 1
  )
  ELSE 0
END;--> statement-breakpoint
ALTER TABLE "memoryPools" ALTER COLUMN "ownerUserId" SET NOT NULL;--> statement-breakpoint
DROP INDEX "idx_memoryPools_active_name";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_memoryPools_owner_name" ON "memoryPools" USING btree ("ownerUserId",lower("name")) WHERE "memoryPools"."deletedAt" IS NULL;