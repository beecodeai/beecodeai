# BeeCodeAI Server

Canonical center server for the multi-Computer architecture. It owns Task/Event/Session desired state and metadata; Runtime, Git/workdir, resource snapshots and Message bodies stay on the target Daemon. Transient APIs validate center relationships and then perform one direct Daemon call without cache, Command, retry queue or fallback.

## Development and verification

Bun is required (version pinned in the repository's `.mise.toml`). Node.js 26 is only used by the webapp build and repository-level tooling.

```bash
bun install --frozen-lockfile
bun run db:check
bun run format:check
bun run lint
bun run typecheck
bun run test
bun run build
bun run start
```

Health probes: `GET|POST /api/server/health` (full readiness) and `GET|POST /api/server/liveness` (process identity, no database). The default development listener is `0.0.0.0:9630`. Server startup requires an external PostgreSQL database URL (17 or 18).

## Configuration

All duration values are integer milliseconds, except `BEECODEAI_SERVER_TASK_TTL` which is integer seconds. Invalid, negative, or (where required) zero values fail startup rather than silently falling back.

| Variable | Default | Meaning |
|---|---:|---|
| `BEECODEAI_SERVER_PUBLIC_URL` | derived listener URL | external URL used by App and execution context |
| `BEECODEAI_SERVER_INTERNAL_URL` | public URL | Tailscale/MagicDNS URL embedded in Computer install commands for Daemon access |
| `BEECODEAI_SERVER_HOST` / `BEECODEAI_SERVER_PORT` | `0.0.0.0` / `9630` | HTTP listener |
| `BEECODEAI_SERVER_DATABASE_URL` | required | canonical PostgreSQL connection URL (17 or 18) |
| `BEECODEAI_SERVER_SECRET_KEY` | non-prod: built-in dev key; prod: required | read-only 主密钥；任意非空字符串经 HKDF-SHA256 派生 32B，用于凭据类字段静态加密（SEC-01）；prod 缺失或等于内置默认值即启动失败 |
| `BEECODEAI_SERVER_DATABASE_POOL_MAX` | `5` | maximum PostgreSQL connections per Server process |
| `BEECODEAI_SERVER_MEILISEARCH_URL` | none | internal Meilisearch URL; search is unavailable when omitted |
| `BEECODEAI_SERVER_MEILISEARCH_API_KEY` | none | Meilisearch key used only by Server |
| `BEECODEAI_SERVER_MEILISEARCH_INDEX` | `tasks` | Meilisearch index name; also changeable at runtime from the App |
| `BEECODEAI_SERVER_SEARCH_SYNC_INTERVAL_MS` | `500` | outbox worker polling interval |
| `BEECODEAI_SERVER_ATTACHMENT_DIR` | `data/attachments` | center attachment bytes |
| `BEECODEAI_SERVER_DAEMON_TIMEOUT_MS` | `30000` | single direct Daemon request deadline |
| `BEECODEAI_SERVER_SCHEDULER_INTERVAL_MS` | `30000` | recurring/follow-up scan |
| `BEECODEAI_SERVER_AUTO_FOLLOW_UP_MS` | `900000` | inactivity window |
| `BEECODEAI_SERVER_TASK_TTL` | `600` | closed Task work-directory cleanup delay in seconds (default 10 minutes); zero disables cleanup. Session messages (Daemon `session-stores`) are kept for 365 days after the task closes (fixed policy) |
| `BEECODEAI_SERVER_CLIENT_IP_MODE` | `direct` | 来源 IP 解析模式：`direct`=只信 TCP 对端；`internal-proxy`=信前置代理**覆盖**的 `X-Forwarded-For` 最左有效 IP（保留内网/Tailscale）。非法/缺省值 fail-closed 为 `direct` |
| `BEECODEAI_SERVER_CORS_ORIGINS` | none | `/api/*` 在客户端壳固定 Origin 之外额外允许的跨源 Origin（逗号分隔 http(s) origin），仅跨服务器 Web 需要；配置为 `*` 时放开为通配（等价改动前行为），与具体 Origin 混配时由 `*` 覆盖。非法值启动失败 |

Meilisearch HTTP 请求超时固定为 30 秒（`SEARCH_REQUEST_TIMEOUT_MS`），不作为部署环境变量暴露。

The three `BEECODEAI_SERVER_MEILISEARCH_*` values can also be changed at runtime from the App (stored in the `serverConfigs` table); the effective order is database row > environment variable > default, and an App save takes effect immediately without restarting the Server.

## Secret 静态加密（SEC-01）

`credentials.envText`、`credentialFiles.content`、`modelProviders.apiKey`、`serverConfigs.value`、`computers.enrollmentCode` 静态加密落库，信封为 `enc:aes:<iv>:<tag>:<ct>`（列级 AAD `"<table>:<column>"`）。

电脑令牌只存 `computers.tokenHash`（`sha256(token)` 的 32 字节摘要）；旧 `computers.computerToken` 列与一次性回填脚本已删除，启动路径不读明文。

- 主密钥只从只读 `BEECODEAI_SERVER_SECRET_KEY` 读取；程序不生成、不写 `deploy.env`。
- Server 启动、`listen` 之前做 wrong-key canary：每张涉及表取一个密文深解，错钥/坏密文即启动失败、容器 unhealthy。启动路径不含明文迁移。
- 读侧只接受 `enc:<已注册 scheme>:` 与 `''`；其余一律 `SecretDecryptFailed`(500)，不做明文兼容。
- 不做在线轮换；密钥泄露只能停服后用旧钥解密、新钥重写。备份是密文，主密钥不随备份；主密钥丢失则密文不可恢复。

V1 permits one active Server process. PostgreSQL and Meilisearch are external dependencies; the repository does not manage their containers or lifecycle. PostgreSQL remains the sole source of truth, while the Meilisearch index may be deleted and rebuilt from the Webapp Human management page. Search failure is reported in Server health without making unrelated Server business unavailable. The attachment path requires persistent storage and must never be shared with a Daemon database or Message/workdir tree. Shutdown on SIGTERM/SIGINT stops new scheduler/search ticks, drains in-flight work, closes WebSocket/HTTP, then closes the PostgreSQL pool.

## Workfile 实时中转

Workfile 使用 `mention://workfile/<computerId>/<fileId>.<ext>` 引用 Agent execution workdir 中的实时文件。Server 只保存 owner Computer、创建来源、canonical path 和安全展示文件名，不保存正文、大小、hash 或可用状态。`GET /api/workfile/<computerId>/<fileId>.<ext>` 每次请求 owner Daemon 打开当前文件并直接流式中转；等待 Daemon 响应头沿用 `BEECODEAI_SERVER_DAEMON_TIMEOUT_MS`，收到响应头后不再施加 JSON RPC 总时限，调用方取消会继续取消上游读取。

`POST /api/workfile/get`（电脑令牌，与正文读取的电脑令牌分支同一归属判定）返回 Workfile 资源元数据：与 `workfile/create` 同一份视图，另在调用方就是文件所属电脑时带 `canonicalPath`。它不调用 Daemon、不读文件，CLI 同机下载据此直接复制本机文件，正文不经过 Server。


## Container

The production image packs the Server, migrations and Web static output behind one listener. It is assembled rather than built in-container: the host produces `webapp/dist` and `build/server-dist`, and the image only copies them.

```bash
node deploy/build-all.mjs     # produces webapp/dist, build/server-dist and the release artifacts
node deploy/build-server.mjs  # or: just the base image (no /dl), building the host outputs first
```

A bare `docker build -f server/Dockerfile .` therefore does not work on its own: the build context has no `build/server-dist` / `webapp/dist` until the host build has run. After the host build, a manual `docker build` must also pass `--build-arg BUN_VERSION=<version from .mise.toml>`; the regular `deploy/build-*.mjs` entries pass it automatically.

For a local image without the `/dl` payload use `node deploy/build-server.mjs` (target `server`); the deployable image uses target `server-with-artifacts`. Deploy through the generated package installer [`deploy/installer/install-quick.sh`](../deploy/installer/install-quick.sh): it starts PostgreSQL 18, Meilisearch and Server by default, or only Server when PostgreSQL / Meilisearch are maintained elsewhere (`--only-server`). See [`docs/deployment-runbook.md`](../docs/deployment-runbook.md) §2.
