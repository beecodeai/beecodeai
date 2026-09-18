# Server 单容器部署

Server 镜像只在部署主机本地构建和使用，不依赖镜像仓库。镜像名固定为 `beecodeai-server:<Build ID>`；Build ID 使用 A1 的完整 `YYYYMMDDHHMMSS-12位commit`，不使用 `latest`。

## 构建与搬运

正式产品构建只使用仓库级入口，在仓库根目录执行：

```bash
node deploy/build-all.mjs --deployment <代号>
# 或只构建 Server（镜像与部署代号无关）
node deploy/build-server.mjs
```

该命令生成统一 Build ID，构建并校验本地镜像 `beecodeai-server:<Build ID>`，同时输出 gzip 压缩的镜像文件：

```text
dist/server.docker
```

Docker 会分别在干净 stage 中对 `server/package-lock.json` 和 `webapp/package-lock.json` 执行带 BuildKit npm cache mount 的 `npm ci`。最终镜像包含 Server production dependencies、Server dist、migration 和 Web dist；Server 与 Web 都注入同一个 Build ID。

把镜像文件复制到另一台部署主机后，使用 Docker 原生命令恢复同名 tag：

```bash
docker image load --input dist/server.docker
```

需要单独排查 Docker 构建时，可以显式复现模块命令；它不是第二套正式产品构建入口：

```bash
BUILD_ID=20260816123045-6d71ed2d1234
docker build \
  --build-arg BEECODEAI_BUILD_ID="$BUILD_ID" \
  -f server/Dockerfile \
  -t "beecodeai-server:$BUILD_ID" \
  .
```

## 部署

Model Provider 迁移必须在停机窗口由运维先执行 `deploy/model-provider-migration.sql`，再启动新版 Server。该 SQL 复用 `server/drizzle/0014_model-provider-config.sql` 并登记 Drizzle 台账；不要让新版 Server 首次启动承担生产迁移。运维使用受保护的数据库连接环境执行 `psql --file deploy/model-provider-migration.sql`（SQL 文件自带事务），不把连接串或密钥写入命令、日志或评论。

准备只含 Server 运行配置的 env 文件。**部署期只要求外部 PostgreSQL 17**；Meilisearch 连接可以留空，之后在 App「我的 → 搜索服务 → 远程配置」里填写（存入 `serverConfigs`，改完立即生效、重启仍在），也可以照旧用环境变量提供：

```dotenv
BEECODEAI_SERVER_DATABASE_URL=postgresql://...
# 以下三项可选；留空时搜索降级为不可用，Server 仍会 ready。
BEECODEAI_SERVER_MEILISEARCH_URL=http://meilisearch:7700
BEECODEAI_SERVER_MEILISEARCH_API_KEY=...
BEECODEAI_SERVER_MEILISEARCH_INDEX=tasks
# 可选：
BEECODEAI_SERVER_DATABASE_POOL_MAX=5
BEECODEAI_SERVER_SEARCH_SYNC_INTERVAL_MS=500
BEECODEAI_SERVER_SEARCH_REQUEST_TIMEOUT_MS=5000
BEECODEAI_SERVER_SEARCH_TASK_TIMEOUT_MS=300000
```

数据库和 Meilisearch 实例由仓库外部运维；Meilisearch 使用固定版本、production mode、独立 volume 和 API key，不对公网暴露。PostgreSQL 是唯一事实源，Meilisearch volume 无需备份，丢失后由 Webapp“我的 → 搜索服务”触发重建。当前 0.5 CPU / 1GB Meilisearch 配置的搜索 P95 门禁为 80,000 篇可搜索文档，接近门禁时应先扩容并用 `npm run search:benchmark` 重新测量。附件目录由部署脚本固定到独立持久卷。命令显式传入面向浏览器/APP 的 `BEECODEAI_SERVER_PUBLIC_URL`，以及写入 Daemon 安装命令的 `BEECODEAI_SERVER_INTERNAL_URL`：

```bash
BUILD_ID=20260816123045-6d71ed2d1234 \
TAILSCALE_IP=100.x.y.z \
DEPLOYMENT=<代号> \
SERVER_PUBLIC_URL=http://100.x.y.z:9630 \
SERVER_INTERNAL_URL=http://100.x.y.z:9630 \
SERVER_ENV_FILE=/secure/beecodeai-server.env \
DOCKER_NETWORK=shared \
CPU_LIMIT=1 \
MEMORY_LIMIT=1g \
LOG_MAX_SIZE=10m \
LOG_MAX_FILE=3 \
./deploy/server-container.sh
```

脚本默认把 Server 加入 external `shared` 网络，使它能通过 env 中的内部 hostname 访问 PostgreSQL 和 Meilisearch；可用 `DOCKER_NETWORK` 显式覆盖。它将 `TAILSCALE_IP:9630` 发布到容器 9630，并固定 `unless-stopped`、CPU/memory 限制、named volume 和 `json-file` 日志轮转。它不会使用 host network、Compose、push/pull，也不管理 Daemon、APK、数据库或 Meilisearch 服务。

可选参数：`CONTAINER_NAME`、`ATTACHMENT_VOLUME`、`ARTIFACTS_DIR`、`DEPLOYMENT`、`HOST_PORT`、`DOCKER_NETWORK`、`HEALTH_TIMEOUT_SECONDS`、`STOP_TIMEOUT_SECONDS`。默认容器名、附件 volume、制品目录和 Docker network 分别是 `beecodeai-server`、`beecodeai-server-attachments`、`/var/lib/beecodeai-server/artifacts`、`shared`。`ARTIFACTS_DIR` 以只读方式挂载到容器同路径，并写入 `BEECODEAI_SERVER_ARTIFACTS_DIR`，Server 用它以 `/dl` 静态托管 daemon/APK 制品。`DEPLOYMENT` 写入容器环境 `BEECODEAI_SERVER_DEPLOYMENT`，只影响 health 的 deployment、网页标题与 daemon 安装命令的 `--deployment`；它不改变容器名、网络或数据库。部署脚本不创建、启动或升级 PostgreSQL/Meilisearch。

## 升级与回滚

先在本机保留旧镜像并构建新 Build ID，然后用同一命令传新 Build ID。脚本有界停止并重建同名容器，等待镜像 healthcheck 通过；持久 volume 不删除。

若新版本失败，传旧 Build ID 再执行同一命令：

```bash
BUILD_ID=<旧Build ID> \
TAILSCALE_IP=100.x.y.z \
DEPLOYMENT=<代号> \
SERVER_PUBLIC_URL=http://100.x.y.z:9630 \
SERVER_INTERNAL_URL=http://100.x.y.z:9630 \
SERVER_ENV_FILE=/secure/beecodeai-server.env \
./deploy/server-container.sh
```

本次 Model Provider 迁移只新增结构化字段并保留旧的 `modelProviders.env`，且新增字段允许旧 Server 写入，因此旧 Server 可以继续读写。回滚只替换 Server 容器，不覆盖 PostgreSQL 或附件。数据库 migration 不自动降级，旧 Server 不会使用新增字段。脚本不做双容器切流或数据库运维。

## 网络与核验

浏览器、APP 和 Daemon 通过宿主 Tailscale IP 与发布端口访问 Server。Server 访问 Daemon 时使用 Daemon 的 Tailscale 地址；容器内 `localhost` 不是宿主地址。同机部署前必须从容器内实测该 Tailscale 地址可达。

```bash
docker inspect beecodeai-server
docker exec beecodeai-server node -e \
  "fetch('http://100.x.y.z:<daemon-port>/api/daemon/status').then(r=>{if(!r.ok)process.exit(1)})"
```

镜像 healthcheck 使用 Node 真实 POST `/api/server/health`，校验 `ready=true`、Server identity、A1 Build ID 格式以及 Build ID 与镜像一致；它只校验已知字段，允许响应新增字段（如 `deployment`）。响应中的 `search` 同时报告正常/延迟/重建中/不可用；Meilisearch 不可用不会把整个 Server 的 `ready` 改为 false。浏览器同源验收：

```bash
BEECODEAI_SERVER_CONTAINER_URL=http://100.x.y.z:9630 \
BEECODEAI_SERVER_DEPLOYMENT=<代号> \
npm --prefix webapp run test:e2e:server-container -- \
  --human-env-file=/secure/human.env \
  --server-env-file=/secure/beecodeai-server.env
```

`human.env` 是独立的 0600 验收凭据文件，只包含
`BEECODEAI_ACCEPTANCE_HUMAN_EMAIL/PASSWORD`；Server env 文件需同时包含
`BEECODEAI_SERVER_BOOTSTRAP_CODE`。fresh Server 首次运行通过可见 Bootstrap 表单创建
账号，再次运行则通过可见 Login 表单验证已初始化容器。命令只传递受控文件路径，
不把密码或 Bootstrap Code 写入 argv。
