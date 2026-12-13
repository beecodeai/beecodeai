# BeeCodeAI 部署运行手册

适用 buildId 形态 `YYYYMMDDHHMMSS-<git12>`。一个构建只有一个 buildId；server 镜像内自带 `/app/server-artifacts/<buildId>/`，`/dl` 只提供当前 build 的制品。

## 1. 部署目录与离线包

部署根：`~/deploy/beecodeai-<deployment>/`

    compose.yaml                0600；值已写入，docker compose ps/logs 可直接用（podman 环境用 podman compose）
    config/deploy.env           0600；部署配置与登录码
    config/server.env           0600；只有 --only-server 才有，放外部 PostgreSQL / Meilisearch / Gitea 连接信息

离线包（`beecodeai-<buildId>/`；正式包同时含 amd64 与 arm64，只打单架构时打包会失败）：

    install-quick.sh            安装器（§2）
    cleanup-server-images.sh    旧镜像清理（§6）
    backup/                     备份参考脚本（§7）
    README.md                   安装器的短版说明
    SHA256SUMS                  解包后先 sha256sum -c SHA256SUMS
    images/<arch>/              每个架构 3 个镜像归档

| 文件 | 镜像 |
| --- | --- |
| `beecodeai-server.docker` | `beecodeai-server:<buildId>` |
| `postgres-18.7-bookworm.docker` | `postgres:18.7-bookworm` |
| `meilisearch-<version>.docker` | `meilisearch:<version>`（版本见 `deploy/meilisearch-android/version.txt`） |

## 2. 安装

在线（先落盘再执行）：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh

离线包目录内：

    ./install-quick.sh

参数、平台前提、装完输出见 [server-install.md](./server-install.md)。

安装器做这些事：以当前用户运行（只有装 Docker、Docker 权限不足走 sudo、装接入器会用到 sudo）；缺 Docker / Compose 时按平台自动补装（RHEL 7 不自动装；已有 rootful podman + compose provider 时用 podman）；按 uname -m 选架构，有 `images/<arch>/` 就 docker load、否则从镜像仓库 pull；生成/复用 `config/deploy.env`（`--only-server` 不生成 DB_PASSWORD / MEILI_MASTER_KEY）；默认装法起 postgres → meilisearch → server 并等 healthcheck，`--only-server` 只起 server；最后装本机接入器（`--no-daemon` 跳过），输出访问地址、登录码、接入器状态、配置路径、buildId。

### 2.1 只装服务端（--only-server）

PostgreSQL 与 Meilisearch 由外面维护（同一台机上的独立容器、独立主机，或者云托管）时用这个模式：安装器只起 server 容器，不创建也不接管这两个服务。

连接信息写在 `config/server.env`（0600），变量名就是 server 自己的键名，安装器原样透传给容器：

    BEECODEAI_SERVER_DATABASE_URL=postgresql://beecodeai:<口令>@pg18dev:5432/beecodeai_qa
    BEECODEAI_SERVER_MEILISEARCH_URL=http://meilisearchdev:7700
    BEECODEAI_SERVER_MEILISEARCH_API_KEY=<密钥>
    BEECODEAI_SERVER_MEILISEARCH_INDEX=tasks_qa
    BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB=8192
    BEECODEAI_SERVER_GITEA_URL=http://<你的 Gitea 地址>:3000
    BEECODEAI_SERVER_GITEA_SERVICE_TOKEN=<令牌>
    BEECODEAI_SERVER_GITEA_SSO_SOURCE_NAME=beecodeai
    BEECODEAI_SERVER_OIDC_CLIENT_ID=beecodeai
    BEECODEAI_SERVER_OIDC_CLIENT_SECRET=<密钥>

| 键 | 必填 | 说明 |
| --- | --- | --- |
| `BEECODEAI_SERVER_DATABASE_URL` | 是 | 外部 PostgreSQL；必须 17 或 18（server 启动时校验） |
| `BEECODEAI_SERVER_MEILISEARCH_URL` | 是 | 外部 Meilisearch 地址 |
| `BEECODEAI_SERVER_MEILISEARCH_API_KEY` | 是 | 访问密钥 |
| `BEECODEAI_SERVER_MEILISEARCH_INDEX` | 否 | 默认 `tasks`；多套部署共用一个 Meili 时必须分开写 |
| `BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB` | 否 | 只决定重建批次：≥4096 用 64 MiB / 4096 篇，否则 16 MiB / 1000 篇。按 Meili 容器的内存上限填，数值单位是 MiB（键名不改，避免已有部署失效） |
| `BEECODEAI_SERVER_GITEA_*`、`BEECODEAI_SERVER_OIDC_*` | 否 | 接入外部 Gitea 用，见 §4 |
| `BEECODEAI_SERVER_PUBLIC_URLS` | 否 | 可选访问地址，逗号分隔；安装面板可切换。一键安装写在 `config/deploy.env` 的 `PUBLIC_URLS`，`--only-server` 直接写这个键 |

数据库和搜索若在自定义 Docker 网络上（不在默认 bridge），在 `config/deploy.env` 里加 `EXTERNAL_NETWORK=shared`。

**模式由本次命令决定**：不带参数是内置数据库，带 `--only-server` 是外部数据库。外部数据库部署升级时必须照样带 `--only-server`，否则会切回内置数据库（数据源改变、原数据不迁移，安装器只提示不阻断）。切换时 `docker compose up --remove-orphans`（podman 下是 `podman compose`）会移除本安装器上次创建的两个容器（命名卷保留），切回默认装法复用原卷。

装完安装器会 POST `/api/server/health`（最长 120 秒）确认就绪：`ready` 为 true 且搜索不是 `unavailable` 才打印结果；连不上会打 server 日志并退出码 1。

## 3. 运维

    cd ~/deploy/beecodeai-<deployment>
    docker compose ps
    docker compose logs -f
    docker compose down

（podman 承载时把上面的 `docker compose` 换成 `podman compose`。）

`compose.yaml` 的值已展开，不需要 `--env-file` 或 `-p`；`--only-server` 的部署用 `env_file: config/server.env` 读外部连接信息，所以 compose 命令要在部署根目录执行。手工 `docker compose up -d` 等价于安装器启动。

## 4. 外部 Gitea

Gitea 不在安装器管理范围，由使用方手工部署。BeeCodeAI 只做接入：地址、服务令牌、OIDC 客户端 ID / 密钥填在 `config/server.env`（或登录后在「系统管理 → Git 配置」里改，改完立即生效）。登录源、回调地址、组映射的完整步骤见 [gitea-integration.md](./gitea-integration.md)。存量 SQLite 实例按 Gitea 官方文档迁移到 PostgreSQL。

### 4.1 部署要点（客户自行部署）

Gitea 由客户自己部署，完整步骤按 [Gitea 官方文档](https://docs.gitea.com/installation/install-with-docker)。与本产品对接时注意：

- 用官方镜像 + 外部 PostgreSQL；数据库只写在 `app.ini` 的 `[database]`（`DB_TYPE = postgres`、`HOST`、`NAME`、`USER`、`PASSWD`），不要再设 `GITEA__database__*`，两处写会互相覆盖。
- 数据目录必须 bind mount 到 `/data`；先建好 `<数据目录>/git/.ssh` 并 `chown -R 1000:1000 <数据目录>/git`、`chmod 700`，否则删用户/同步公钥会报 `authorized_keys.tmp: permission denied`。
- 启动时设 `GITEA__server__ROOT_URL`、`GITEA__server__DOMAIN`、`GITEA__server__SSH_PORT`、`GITEA__server__SSH_LISTEN_PORT`、`GITEA__actions__ENABLED=true`、`GITEA__security__INSTALL_LOCK=true`。
- `[security] SECRET_KEY` 必须显式设置（随机值）；为空时 Gitea 用公开默认常量，它只用于加密 `secret` 等数据库字段。
- 健康检查：`curl -fsS <访问地址>/api/healthz`。

## 5. 升级与回滚

升级：用新构建离线包里的 `./install-quick.sh` 重跑（在线装法就是重跑下载的那条命令）。可省略 `--deployment`：本机只有一个部署时沿用它，有多个部署时必须写明；有多个部署却省略时安装器会直接失败。`config/` 与命名卷保留，`compose.yaml` 重新生成。外部数据库部署重跑时必须照样带 `--only-server`（见 §2.1）。

注意 `SERVER_BUILD_ID` 是在启动容器**之前**写进 `config/deploy.env` 的，所以升级失败时它已经是新 buildId，不能拿它当「最后成功版本」；回滚以镜像和离线包为准。

本机接入器：升级后它会自己向服务器版本收敛（见 [Daemon 部署手册 §自动升级](./deploy-daemon.md#自动升级收敛到服务器同版本)），不需要逐台点。运维要知道的三点：

- **只升不降**：服务器回滚后已升到新版本的接入器不会自动降回；需要一致时用下面的引导脚本重装回旧版本（会重启接入器）。
- **慢速公网首次升级要先重跑安装包**：这个能力上线前的旧接入器仍是 60 秒整体下载超时，慢速站点第一次自动升级会失败（自动升级无法自举）。先重跑完整安装包或用引导脚本，并确认自建反代（nginx `proxy_read_timeout`/`send_timeout`）已放长到 ≥ 10–30 分钟。
- **升级窗口**：第 1 轮（Server 启动后 10 分钟）只升空闲机器，之后轮次强制升级；并发软上限 2 台，机队大时可能几十小时才铺完，这是预期而不是故障。

要手动强制升级某台，用服务端下发的引导脚本（已装过 = 用现有配置重装，等于升级，会重启接入器）：

    curl -fsS <访问地址>/install.sh -o /tmp/beecodeai-daemon.sh && bash /tmp/beecodeai-daemon.sh

访问地址是回环地址（`127.0.0.1` / `localhost`）而机器配了 HTTP 代理时，给命令加 `no_proxy=127.0.0.1,localhost` 和 `NO_PROXY=127.0.0.1,localhost`，否则内层下载会被代理解析。

回滚：用上一个离线包重跑安装器（本机只有一个部署时可省略 `--deployment`；有多个部署时必须写明），server 镜像与 `/dl` 制品（含 APK）随包回退。默认装法会连带把接入器装回旧版本；`--only-server` 不装也不升级接入器，回滚后要另跑旧服务的引导脚本（见上）。数据库迁移不做自动降级，跨迁移回滚必须用备份恢复。Meilisearch 数据目录在容器启动时随镜像升级（`MEILI_UPGRADE_DB`），升级后旧镜像无法打开；搜索索引可重建，回滚时删除 `beecodeai-<deployment>_meilisearch-data` 卷，再从搜索管理页重建索引（外部 Meili 由维护方处理，索引名不变即可重建）。

### 5.1 升级后自查

1. health：`curl -fsS <访问地址>/api/server/health` 返回 `ready=true`、`buildId` 是本次版本、`search.state` 不是 `unavailable`；只看进程在不在可以 `curl -fsS <访问地址>/api/server/liveness`（不查数据库）。
2. 容器：`docker compose ps` 里 server 是 healthy，`docker inspect -f '{{.RestartCount}}' beecodeai-server-<deployment>` 为 0。
3. 迁移：`docker exec -i <PG 容器> psql -U <用户> -d <库> -c 'select count(*) from "__drizzle_migrations"'` 条数只增不减；有迁移的升级要核对新增条数。
4. 日志：`docker compose logs server --since 10m` 无 error/fatal。
5. 制品：`<访问地址>/dl/<buildId>/metadata.json` 返回 200 且 `buildId` 一致。
6. 功能：登录一次，打开任务与附件，搜索能搜到刚改的任务。
7. 接入器（默认装法）：`~/.beecodeai-<deployment>/bin/beecodeai --version` 与 buildId 一致，`systemctl is-active beecodeai-daemon-<deployment>` 为 active。

## 6. 旧镜像清理

升级后旧 `beecodeai-server:<buildId>` 镜像不会自动删。用离线包里的工具：

    sudo ./cleanup-server-images.sh          # 默认保留最近 3 个
    sudo KEEP_IMAGES=5 ./cleanup-server-images.sh

它会跳过仍被容器（含已停止的）引用的镜像。没有离线包时按同样规则手工删：保留最近 3 个，并跳过 `docker ps -a` 里出现的镜像。

## 7. 备份

离线包根目录的 `backup/` 是参考脚本（`backup.sh`、`backup.env.example`、`README.md`），不随安装流程安装，也不进 App。备份存到哪里、怎么加密因人而异：按 [deploy/backup/README.md](../deploy/backup/README.md) 复制脚本、改配置，自己决定用 systemd timer 还是 cron 定时。

脚本一次快照覆盖 Server 数据库、附件、部署配置、Gitea（`/data` 与 `pg_dump` 的库）与接入器状态；恢复步骤、Gitea 成对恢复的注意点和隔离演练方法都在同一份 README 里。

## 8. 排障

- `/dl` 404：镜像只带当前 build，升级后访问旧 buildId 的路径返回 404 属正常。当前 build 仍 404 时，确认镜像内 `/app/server-artifacts/<buildId>/metadata.json` 存在，且 `BEECODEAI_SERVER_ARTIFACTS_DIR` 指向它。
- 安装器报镜像缺失：离线包 `images/<arch>/` 不完整；在线检查 `IMAGE_REGISTRY` 和 TCR 凭据。
- Agent 自检在自建反代后报超时：`agent/selfTest` 客户端等待 150 秒（服务端 deadline 120 秒）；nginx 默认 `proxy_read_timeout`/`send_timeout` 60 秒会先断开。把反代读超时调到 ≥150 秒，否则界面报超时而后台仍在跑。
- 搜索重建慢 / 增量索引慢：先看容器 swap（`docker exec <meili> cat /sys/fs/cgroup/memory.swap.current`；podman 下把 `docker exec` 换成 `podman exec`），非 0 就是索引缓冲被换出。每个索引线程固定预留 150 MiB，所以有内存上限时 `MEILI_MAX_INDEXING_THREADS` 不要超过「上限 × 40% ÷ 150 MiB」；同时让 `memswap_limit` 等于内存上限。重建批次随 `BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB` 调整。同一台机器上多个部署共用一个外部 Meilisearch 时不要同时重建。

端口冲突、访问地址不对、接入器没起来见 [server-install.md](./server-install.md) 的排障表。
