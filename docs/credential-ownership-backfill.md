# Credential 归属回填说明（BASE-01）

本文件说明 `server/scripts/backfill-credential-ownership.ts` 做什么、怎么试跑、失败怎么处理。
**执行时机见 [credential-ownership-deployment.md](./credential-ownership-deployment.md)：开发任务只交付脚本，执行在生产上线/部署时由部署执行者进行。**

## 背景

- 2026-09-16 起，`credentials` 新增两个字段：
  - `repoId`：这张凭证归属哪个代码库（1:1）；
  - `autoMaterialize`：是否在该代码库的任务启动时自动带上这张凭证（只在归属代码库生效）。
- 旧的 `repos.credentialIds`（JSON 数组）不再写入，保留为废弃列，由收尾任务在部署完成后单独删除。

## 脚本做什么

1. **归属回填**：读同目录的 `credential-ownership-map.json`（留档映射，逐条带规则与依据），把 `repoId` 写入仍为空的凭证。
2. **自动物化回填**：某凭证若出现在**其归属代码库**的旧 `repos.credentialIds` 里，则 `autoMaterialize = true`，否则 `false`。
3. 不覆盖已有非空 `repoId`（幂等：重复执行不重复写）。

映射规则（artifact 内每条都有标注）：

| 规则 | 含义 |
|---|---|
| `R-USE` | 最近使用这张凭证的代码库（以引用它的 Task 的 `updatedAt` 近似） |
| `R-NAME` | 无使用证据，按凭证名称 / 描述 / 文件名人工判定 |
| `R-BOSS` | Boss 明确指定 |

> artifact 是读快照，不会自行改归属；发现新凭证或不一致时按下方「失败与人工决策」处理。

## 用法

脚本只连生产 canonical 库，必须显式提供 `BEECODEAI_SERVER_DATABASE_URL`：

```bash
# 试跑（默认，不写库）
BEECODEAI_SERVER_DATABASE_URL='<canonical db url>' \
  npm run backfill:credential-ownership

# 正式执行（单事务、幂等）
BEECODEAI_SERVER_DATABASE_URL='<canonical db url>' \
  npm run backfill:credential-ownership -- --apply
```

输出为 JSON，含四类计数与清单：

| 类 | 含义 |
|---|---|
| `toWrite` | `repoId IS NULL` 且在 map 内、目标合法（含软删凭证） |
| `consistent` | `repoId` 已等于 map 值 |
| `mismatch` | 已有 `repoId` 与 map 不一致（不静默改写） |
| `invalidTarget` | map 的目标 Repo 缺失 / 软删 / `systemTest` |
| `missingCredential` | map 里的凭证 id 在库中不存在 |
| `uncovered` | 仍无 `repoId` 且不在有效 map 内（会挡住收尾 `SET NOT NULL`） |
| `nonOwnerMaterialized` | 曾被非归属代码库物化的凭证（apply 后只在归属库生效，仅报告） |

## 失败与人工决策

以下任一非空时，脚本以非零退出且**不写库**：

- `mismatch`：人工确认后，直接改数据或更新 artifact，再重跑；
- `invalidTarget` / `missingCredential`：修正 artifact 或补齐 Repo；
- `uncovered`：为新增/未覆盖的凭证补映射（按 `R-USE` / `R-NAME` 规则），更新 artifact 后重跑。

`--apply` 单事务执行，失败整体回滚，可安全重跑。

## 与收尾轮的关系

回填成功（`SELECT count(*) FROM credentials WHERE "repoId" IS NULL` = 0）后，收尾任务才执行：

- `ALTER TABLE credentials ALTER COLUMN "repoId" SET NOT NULL`；
- `ALTER TABLE repos DROP COLUMN "credentialIds"`（废弃列）。
