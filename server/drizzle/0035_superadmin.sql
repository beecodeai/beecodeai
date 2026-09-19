ALTER TABLE "users" ADD COLUMN "isSuperAdmin" boolean DEFAULT false NOT NULL;
-- 存量实例：把最早创建的 active 用户（bootstrap 用户）设为 superadmin；无 active 用户则不设。
UPDATE "users" SET "isSuperAdmin" = true WHERE "id" = (
  SELECT "id" FROM "users" WHERE "status" = 'active' ORDER BY "id" LIMIT 1
);
