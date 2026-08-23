# V5 SQLite → PostgreSQL 17 离线迁移

该流程在隔离环境把 V5 SQLite 快照转换为 PostgreSQL 17，再交付 PG custom dump 和附件压缩包。生产 Server 不读取 SQLite。

## 前提

- 在 `server/` 执行 `npm ci`，离线工具所需的 `better-sqlite3` 仅位于 `devDependencies`。
- 准备只读 V5 SQLite 快照及其 uploads 目录；多个历史 uploads 可按“新到旧”重复传入。
- 准备全新的 PostgreSQL 17 database。`BEECODEAI_SERVER_DATABASE_URL` 使用该库的受限应用 role。
- 准备全新的附件 staging 目录。数据库业务表或附件目录非空时，导入会拒绝执行。
- 正式迁移前先备份；未经 Boss 单独授权，不读取正式快照，不操作生产库或正式附件目录。

## 导入与源侧对账

```bash
export BEECODEAI_SERVER_DATABASE_URL='<isolated-pg17-app-url>'

npm run v5:import -- \
  --snapshot /path/to/v5-snapshot.db \
  --uploads /path/to/current/uploads \
  --uploads /path/to/older/uploads \
  --attachments /path/to/staging/attachments \
  --computer-name imported-v5-computer \
  --report /path/to/work/migration-report.json \
  --markdown /path/to/work/migration-report.md
```

导入使用单个 PostgreSQL 事务。数据库写入或引用审计失败时事务回滚，并删除本轮隔离附件 staging。超过 25 MiB 的附件保留其引用（写入 V6 时统一为 `mention://attachment/`），不复制正文、不写附件行，并在报告的 `oversizedRefs` 中单独列出；其他数据继续导入。成功后可独立重跑源侧校验：

```bash
npm run v5:verify -- \
  --snapshot /path/to/v5-snapshot.db \
  --attachments /path/to/staging/attachments \
  --report /path/to/work/migration-report.json
```

任一不一致均非零退出。不要在失败目标上修补或覆盖重跑；删除隔离 database 和 staging 后重新开始。

## 生成交付包

package 会先执行不依赖 SQLite 的目标侧校验，再使用 PostgreSQL 17 `pg_dump`。默认通过 `postgres:17-bookworm` Docker 镜像运行客户端；也可用 `--pg-dump /path/to/pg17/pg_dump` 指定本机 PG17 客户端。

```bash
npm run v5:package -- \
  --attachments /path/to/staging/attachments \
  --report /path/to/work/migration-report.json \
  --markdown /path/to/work/migration-report.md \
  --output /path/to/delivery
```

输出：

- `beecodeai-v5-postgresql17.dump`
- `beecodeai-v5-attachments.tar.gz`
- `migration-report.json`
- `migration-report.md`
- `SHA256SUMS`

交付前在输出目录运行 `sha256sum -c SHA256SUMS`。

## 恢复与切换

1. 备份并清理正式目标；目标 database 和正式附件目录必须为空。
2. 校验 `SHA256SUMS`。
3. 用 PostgreSQL 17 客户端恢复：

```bash
pg_restore \
  --dbname "$BEECODEAI_SERVER_DATABASE_URL" \
  --single-transaction --exit-on-error --no-owner --no-acl \
  beecodeai-v5-postgresql17.dump
```

4. 将附件包解压到空正式附件目录。
5. 运行不依赖 SQLite 的目标侧门禁：

```bash
npm run v5:verify -- \
  --target-only \
  --attachments /path/to/formal/attachments \
  --report migration-report.json
```

6. 门禁通过后启动匹配版本 Server，检查历史 Task/Event/Session，并创建新记录确认 identity sequence 继续递增。

恢复或校验失败时停止切换，清理目标后重新恢复，不在未知已有数据上覆盖式导入。

## 本地闭环验收

以下命令使用凭据提供的管理 URL 创建并删除两个隔离 PG17 database，覆盖失败回滚、附件清理、重复导入拒绝、sequence、新库 dump/restore 往返：

```bash
npm run v5:accept
```
