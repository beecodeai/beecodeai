# BeeCodeAI V5 → PostgreSQL 17 数据迁移操作手册

本文用于把 V5 SQLite 数据和附件转换成可交付的 PostgreSQL 17 制品，并在 V6 Server 的空 PostgreSQL 数据库中恢复。SQLite 只在一次性离线转换环境读取；V6 Server 运行时不依赖 SQLite。

## 0. 重要边界

- 正式快照、生产数据库和正式附件目录属于生产数据，执行前必须得到本次迁移授权。
- 目标数据库和附件目录必须为空。发现未知已有业务数据时立即停止，不覆盖式导入。
- 先备份、再清理/新建目标、再恢复、再验证；`verify` 非零时不得启动或切换 Server。
- 任何命令示例中的 URL、密码和路径都用环境变量或占位符传入，不要写入日志、评论或脚本。

## 1. 准备目录与工具

在隔离的转换主机执行：

```bash
git clone <repo-url> beecodeai
cd beecodeai
npm ci
cd server
npm ci
```

需要 Node.js 24、`better-sqlite3`（仅 devDependency）、PostgreSQL 17 客户端（`pg_dump`、`pg_restore`）和 `sha256sum`。准备以下变量：

```bash
export V5_DB=/secure/v5/server.db
export V5_UPLOADS_CURRENT=/secure/v5/uploads
export WORK=./tmp/v5-migration
export PG_APP_URL='<隔离 PG17 的受限应用连接串>'
export BEECODEAI_SERVER_DATABASE_URL="$PG_APP_URL"
mkdir -p "$WORK" "$WORK/uploads-snapshot" "$WORK/attachments" "$WORK/delivery"
```

## 2. 只读导出 V5 SQLite 与附件

不要直接在运行中的 SQLite 文件上复制。先使用 SQLite 在线备份生成快照，再复制附件；原库和原附件只读保留。

```bash
sqlite3 "$V5_DB" ".backup '$WORK/v5-snapshot.db'"
rsync -a --checksum "$V5_UPLOADS_CURRENT/" "$WORK/uploads-snapshot/"
sha256sum "$WORK/v5-snapshot.db" > "$WORK/source.SHA256SUMS"
```

如果历史 uploads 目录也包含旧附件，按“新到旧”的顺序准备多个目录；导入器会按参数顺序取首个命中：

```bash
export V5_UPLOADS_OLDER=/secure/v5/uploads-archive
```

## 3. 创建隔离 PG17 目标并确认为空

使用 PostgreSQL 管理连接创建本次独立数据库，并显式授予受限应用角色。管理连接不能传给 Server：

```bash
createdb --maintenance-db postgres --owner beecodeai_prod beecodeai_v6_import
psql "$PG_ADMIN_URL" -v ON_ERROR_STOP=1 \
  -c "GRANT ALL ON DATABASE beecodeai_v6_import TO beecodeai_prod;"
export BEECODEAI_SERVER_DATABASE_URL='<指向 beecodeai_v6_import 的 beecodeai_prod 连接串>'
```

目标必须由匹配版本 Server 迁移创建 schema；确认 `current_database()` 正确后再继续。若数据库已有业务表/数据，删除并重新 provision，禁止在未知数据上运行导入。

## 4. 导入、验证与报告

```bash
cd server
npm run v5:import -- \
  --snapshot "$WORK/v5-snapshot.db" \
  --uploads "$WORK/uploads-snapshot" \
  --attachments "$WORK/attachments" \
  --computer-name imported-v5-computer \
  --report "$WORK/migration-report.json" \
  --markdown "$WORK/migration-report.md"

npm run v5:verify -- \
  --snapshot "$WORK/v5-snapshot.db" \
  --attachments "$WORK/attachments" \
  --report "$WORK/migration-report.json"
```

有历史 uploads 时，在上面的命令中再追加一个参数：

```bash
  --uploads "$V5_UPLOADS_OLDER"
```

导入在单个 PostgreSQL 事务中按依赖顺序批量写入，显式 ID 完成后校正 identity sequence。超过 25 MiB 的附件保留原引用，跳过正文和附件行，并单独进入 `oversizedRefs` 报告；其他数据继续导入。数据库失败、引用审计失败或附件写入失败都会回滚并清理本轮 staging。验证必须报告并核对：表行数、ID/reference、Task Event、mention、墓碑/补桩、丢弃项、附件存在性/大小/sha256、超限附件清单、抽样字段和 sequence。任一不一致均以非零退出。

失败后不要修补目标重跑：删除隔离数据库和附件 staging，重新从快照开始。

## 5. 生成交付制品

只有 `v5:verify` 通过后才打包：

```bash
npm run v5:package -- \
  --attachments "$WORK/attachments" \
  --report "$WORK/migration-report.json" \
  --markdown "$WORK/migration-report.md" \
  --output "$WORK/delivery"

cd "$WORK/delivery"
sha256sum -c SHA256SUMS
```

交付目录包含：

- `beecodeai-v5-postgresql17.dump`（PG17 custom format）
- `beecodeai-v5-attachments.tar.gz`
- `migration-report.json`、`migration-report.md`
- `SHA256SUMS`

通过受控文件传输把整个 delivery 目录送到部署主机；传输后再次执行 `sha256sum -c SHA256SUMS`。附件包应解压到临时目录，确认其中只有本次 manifest 文件后再进入正式目录。

## 6. 正式 PostgreSQL 恢复

先停止/摘除旧 Server，备份现有 PostgreSQL 和附件目录，并确认回滚路径可用。正式恢复目标必须为空：

```bash
export BEECODEAI_SERVER_DATABASE_URL='<正式 beecodeai_prod 的 beecodeai_prod 连接串>'
sha256sum -c /secure/v5-delivery/SHA256SUMS

pg_restore \
  --dbname "$BEECODEAI_SERVER_DATABASE_URL" \
  --single-transaction --exit-on-error --no-owner --no-acl \
  /secure/v5-delivery/beecodeai-v5-postgresql17.dump
```

附件不要直接覆盖正在使用的目录。先解压到同文件系统 staging 目录，核对 manifest 后，在 Server 停止窗口内将空正式附件目录原子替换为 staging：

```bash
tar -xzf /secure/v5-delivery/beecodeai-v5-attachments.tar.gz -C /secure/v5-attachments-staging
```

## 7. 干净 schema 与恢复后门禁

V6 未正式上线，当前 Server 只支持从 `server/drizzle/0000_canonical-postgresql.sql` 创建的最终 schema。`repos.workdirCacheJson` 在 baseline 中直接是 `text`，不再保留旧版 JSONB→text 顺序迁移。

因此必须用当前代码重新执行本手册第 3～5 节生成交付制品；不要复用 #545 的旧 dump，也不要在旧 V6 PostgreSQL 数据库上尝试原地升级。实际 V5 快照、制品生成和生产恢复由任务 #573 执行，本任务只维护代码库中的 schema、工具与文档。

启动匹配版本前执行目标侧验证：

```bash
npm run v5:verify -- \
  --target-only \
  --attachments /secure/beecodeai/attachments \
  --report /secure/v5-delivery/migration-report.json
```

验证通过后启动 Server，确认：

1. `computers.id=1`（dump 中的 V5 锚点）仍存在；历史 Task/Event/Session 可读取。
2. 新建 Computer、Task、Event、Session 的 ID 均大于导入数据最大值。
3. `executionContext/get`、`session/gitStatus`、`session/contextUsage` 等依赖 `workdirCacheJson` 的接口正常。
4. 附件数量、大小和 sha256 与报告一致。

## 8. 失败与回滚

- `pg_restore` 失败：`--single-transaction` 应使数据库不留下半成品；保持旧 Server 不启动，清理空目标后从同一 dump 重试。
- `verify --target-only` 失败：停止切换，保留证据和报告；恢复正式数据库/附件备份，不在未知状态上继续写入。
- 附件校验失败：不要替换正式目录；删除 staging，重新传输并校验附件包。
- 新 Server 启动或业务回归失败：停止新 Server，恢复数据库与附件备份，重新启用旧版本；修复后必须从空目标重新恢复。

## 9. 关闭与留档

保存源快照校验值、delivery `SHA256SUMS`、`migration-report.*`、恢复时间、目标 database 名称、Server build ID 和最终验证结果。确认备份可恢复后，再按生产数据保留策略清理临时快照、staging 和传输副本；不要删除唯一备份。
