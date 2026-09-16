# Credential 归属回填部署文档（BASE-01）

**本文件是部署执行清单。开发任务只交付脚本与文档，不在开发任务里执行生产回填。**

## 1. 前置

- 新 Server 镜像（含第 31 条迁移：`credentials.repoId` / `autoMaterialize` / 索引）已构建并准备上线。
- 拿到生产 canonical 库连接串（部署专用 `BEECODEAI_SERVER_DATABASE_URL`，**不得**使用本地开发库凭据）。
- 回填脚本与映射清单随本 PR 交付：
  - `server/scripts/backfill-credential-ownership.ts`
  - `server/scripts/credential-ownership-map.json`

## 2. 执行者与机器

- **谁执行**：部署执行者（DevOps）。
- **在哪台机**：能直连生产库的发布主机。
- **用什么凭据**：部署环境的 `BEECODEAI_SERVER_DATABASE_URL`。

## 3. 顺序

1. **新 Server 上线**（启动时自动应用第 31 条结构迁移：加 `repoId` + `autoMaterialize` + 索引；**不删废弃列**）。
2. 确认新版 `credential/create|update|copy`、`repo/create|update` 已生效。
3. **试跑回填**（不写库）：
   ```bash
   BEECODEAI_SERVER_DATABASE_URL='<canonical db url>' \
     npm run backfill:credential-ownership
   ```
   期望：`mismatch` / `invalidTarget` / `missingCredential` / `uncovered` 全空，退出码 0。
4. **正式回填**（单事务、幂等）：
   ```bash
   BEECODEAI_SERVER_DATABASE_URL='<canonical db url>' \
     npm run backfill:credential-ownership -- --apply
   ```
5. **校验读数**：
   ```sql
   SELECT count(*) FROM credentials WHERE "repoId" IS NULL;  -- 期望 0
   ```
6. 通知后续收尾任务：`repoId` 已收敛，可执行 `SET NOT NULL` 与删除废弃列 `repos.credentialIds`。

## 4. 失败重试与回滚

- 试跑出现 `mismatch`/`invalidTarget`/`missingCredential`/`uncovered`：按
  [credential-ownership-backfill.md](./credential-ownership-backfill.md) 的「失败与人工决策」处理，**不要直接 apply**。
- `--apply` 单事务：任一步失败整体回滚，可安全重跑（`WHERE "repoId" IS NULL` 幂等）。
- 回填只写 `credentials.repoId` / `autoMaterialize`，不删列、不改其他表；如需回退，把这两列置回空/false 即可（旧 Server 仍可运行，废弃列尚未删除）。

## 5. 备注（兼容）

- 旧 App 发送的 `repo/create|update.credentialIds` 会被忽略，其余字段照常保存；该「关联凭证」不生效，随 App 更新消失。
- 新 App 的 Repo 页对每张归属凭证用 `credential/update` 单凭证切换「任务启动时自动带上该凭证」。
