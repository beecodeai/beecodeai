# BeeCodeAI Server

Canonical center server for the multi-Computer architecture. It owns Task/Event/Session desired state and metadata; Runtime, Git/workdir, resource snapshots and Message bodies stay on the target Daemon. Transient APIs validate center relationships and then perform one direct Daemon call without cache, Command, retry queue or fallback.

## Development and verification

Node.js 24 is required.

```bash
npm ci
npm run db:check
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
npm start
```

Health RPC: `POST /api/server/health`. The default development listener is `0.0.0.0:9630`. Server startup requires an external PostgreSQL 17 database URL.

## Configuration

All duration values are integer milliseconds, except `BEECODEAI_SERVER_TASK_TTL` which is integer seconds. Invalid, negative, or (where required) zero values fail startup rather than silently falling back.

| Variable | Default | Meaning |
|---|---:|---|
| `BEECODEAI_SERVER_PUBLIC_URL` | derived listener URL | external URL used by App and execution context |
| `BEECODEAI_SERVER_INTERNAL_URL` | public URL | Tailscale/MagicDNS URL embedded in Computer install commands for Daemon access |
| `BEECODEAI_SERVER_HOST` / `BEECODEAI_SERVER_PORT` | `0.0.0.0` / `9630` | HTTP listener |
| `BEECODEAI_SERVER_DATABASE_URL` | required | canonical PostgreSQL 17 connection URL |
| `BEECODEAI_SERVER_SECRET_KEY` | non-prod: built-in dev key; prod: required | read-only 主密钥；任意非空字符串经 HKDF-SHA256 派生 32B，用于凭据类字段静态加密（SEC-01）；prod 缺失或等于内置默认值即启动失败 |
| `BEECODEAI_SERVER_DATABASE_POOL_MAX` | `5` | maximum PostgreSQL connections per Server process |
| `BEECODEAI_SERVER_MEILISEARCH_URL` | none | internal Meilisearch URL; search is unavailable when omitted |
| `BEECODEAI_SERVER_MEILISEARCH_API_KEY` | none | Meilisearch key used only by Server |
| `BEECODEAI_SERVER_MEILISEARCH_INDEX` | `tasks` | Meilisearch index name; also changeable at runtime from the App |
| `BEECODEAI_SERVER_SEARCH_SYNC_INTERVAL_MS` | `500` | outbox worker polling interval |
| `BEECODEAI_SERVER_SEARCH_REQUEST_TIMEOUT_MS` | `5000` | one Meilisearch HTTP request deadline |
| `BEECODEAI_SERVER_ATTACHMENT_DIR` | `data/attachments` | center attachment bytes |
| `BEECODEAI_SERVER_BACKUP_STATUS_DIR` | none | read-only host backup status dir (bind-mounted by `deploy/enterprise/deploy.sh`); when unset the backup status is reported unavailable |
| `BEECODEAI_SERVER_DAEMON_TIMEOUT_MS` | `30000` | single direct Daemon request deadline |
| `BEECODEAI_SERVER_SCHEDULER_INTERVAL_MS` | `30000` | recurring/follow-up scan |
| `BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS` | `900000` | inactivity window |
| `BEECODEAI_SERVER_TASK_TTL` | `259200` | closed Task daemon-materialization cleanup delay in seconds (default 3 days); zero disables cleanup |
| `BEECODEAI_SERVER_CLIENT_IP_MODE` | `direct` | 来源 IP 解析模式：`direct`=只信 TCP 对端；`internal-proxy`=信前置代理**覆盖**的 `X-Forwarded-For` 最左有效 IP（保留内网/Tailscale）。非法/缺省值 fail-closed 为 `direct` |

The three `BEECODEAI_SERVER_MEILISEARCH_*` values can also be changed at runtime from the App (stored in the `serverConfigs` table); the effective order is database row > environment variable > default, and an App save takes effect immediately without restarting the Server.

## Secret 静态加密（SEC-01）

`credentials.envText`、`credentialFiles.content`、`modelProviders.apiKey`、`serverConfigs.value`、`computers.computerToken`、`computers.enrollmentCode` 静态加密落库，信封为 `enc:aes:<iv>:<tag>:<ct>`（列级 AAD `"<table>:<column>"`）。

- 主密钥只从只读 `BEECODEAI_SERVER_SECRET_KEY` 读取；程序不生成、不写 `deploy.env`。
- Server 启动时、`listen` 之前执行一次性存量迁移（keyset 分批 + CAS，失败即启动失败）；已加密值只做结构校验，每表取一个密文做 canary 深解，错钥不 healthy。
- 读侧只接受 `enc:<已注册 scheme>:` 与 `''`；其余一律 `SecretDecryptFailed`(500)，不做明文兼容。
- 不做在线轮换；密钥泄露只能停服后用旧钥解密、新钥重写（复用 `backfill:secret-encryption` 的离线路径即可）。备份是密文，主密钥不随备份；主密钥丢失则密文不可恢复。
- 手动诊断/回填：`node dist/backfill-secret-encryption.js [--apply] [--verify] [--no-migrate]`（默认 dry-run）。

V1 permits one active Server process. PostgreSQL and Meilisearch are external dependencies; the repository does not manage their containers or lifecycle. PostgreSQL remains the sole source of truth, while the Meilisearch index may be deleted and rebuilt from the Webapp Human management page. Search failure is reported in Server health without making unrelated Server business unavailable. The attachment path requires persistent storage and must never be shared with a Daemon database or Message/workdir tree. Shutdown on SIGTERM/SIGINT stops new scheduler/search ticks, drains in-flight work, closes WebSocket/HTTP, then closes the PostgreSQL pool.

## Workfile 实时中转

Workfile 使用 `mention://workfile/<computerId>/<fileId>.<ext>` 引用 Agent execution workdir 中的实时文件。Server 只保存 owner Computer、创建来源、canonical path 和安全展示文件名，不保存正文、大小、hash 或可用状态。`GET /api/workfile/<computerId>/<fileId>.<ext>` 每次请求 owner Daemon 打开当前文件并直接流式中转；等待 Daemon 响应头沿用 `BEECODEAI_SERVER_DAEMON_TIMEOUT_MS`，收到响应头后不再施加 JSON RPC 总时限，调用方取消会继续取消上游读取。

## 存量 Repo 成员映射（backfill-repo-membership）

BASE-02 的迁移不回填存量 Repo 的 owner/成员/Agent 归属；存量必须由显式 map artifact 补齐，不能自动按 Computer owner 推导。

回填脚本在 `src/backfill-repo-membership.ts`，编译进生产镜像 `dist/backfill-repo-membership.js`；由运维在 Server 容器内手工执行。map 每库可声明 `ownerUserId`（写 `repos.ownerUserId`，仅当为空）、`users`（写 `repoMembers`）、`agentIds`（并入 `repos.agentIds`）。默认 dry-run，先审阅再写入：

```bash
docker compose -f <data-dir>/docker-compose.yaml exec -T server \
  node dist/backfill-repo-membership.js --map - < repo-membership-map.json
docker compose -f <data-dir>/docker-compose.yaml exec -T server \
  node dist/backfill-repo-membership.js --map - --apply < repo-membership-map.json
```

`--apply` 才在单事务内写入；未列出的 Repo 不动，默认跳过软删 Repo，只填空不覆盖已有 owner/成员，冲突只报告，可重复执行（幂等）。dry-run 摘要给出 ownerSets/memberAdds/agentAdds 与冲突（含 repoName 缺失/不一致），审阅后再 apply。

`scripts/backfill-repo-membership-map.json` 是当前生产映射（每库 ownerUserId=1，Human=userId 1 maintainer；Agent = 其任务用过的代理，含已删除 Agent 作坏引用）。`scripts/repo-membership-coverage.sql` 是只读覆盖核对 SQL，用于准备/核对 map（升级后 schema 到 tip 才能跑）。

本地源码直跑（开发）：`npx tsx src/backfill-repo-membership.ts --map scripts/backfill-repo-membership-map.json --no-migrate`。

## Container

The production image includes the Server, migrations and Web static output on one listener. Build from the repository root with the A1 Build ID:

```bash
BUILD_ID=<A1_BUILD_ID>
docker build --build-arg BEECODEAI_BUILD_ID="$BUILD_ID" \
  -f server/Dockerfile -t "beecodeai-server:$BUILD_ID" .
```

Deploy through the enterprise package script [`deploy/enterprise/deploy.sh`](../deploy/enterprise/deploy.sh): by default it starts bundled PostgreSQL 17 / Meilisearch, and `--external-env-file` reuses existing ones. See [`docs/enterprise-runbook.md`](../docs/enterprise-runbook.md) §2.
