# BeeCodeAI 部署运行手册

适用 buildId 形态 `YYYYMMDDHHMMSS-<git12>`。一个构建只有一个 buildId；server 镜像内自带 `/app/server-artifacts/<buildId>/`。

## 1. 目录

部署根：`~/deploy/beecodeai-<deployment>/`

    compose.yaml                0600；值已写入，docker compose ps/logs 可直接用（podman 环境用 podman compose）
    config/deploy.env           0600；部署配置与登录码
    config/server.env           0600；只有 --only-server 才有，放外部 PostgreSQL / Meilisearch / Gitea 连接信息

镜像（每个架构 3 个归档）：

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

安装器做这些事：

1. 以当前用户运行，**不需要 root**；只有「装 Docker」「Docker 权限不足改走 sudo docker」「安装本机守护进程」会用到 sudo。
2. 检查 Docker / Compose v2；缺 Docker 且是 Ubuntu / Debian / CentOS / Fedora / RHEL 8–10 / Alibaba Cloud Linux 3 / TencentOS Server 3 时自动装（RHEL 7 不自动装）；缺 Compose 插件时自动补装。已有 podman + compose provider 的机器用 podman 承载（rootful，见 server-install.md「podman」）。
3. 按 uname -m 选 amd64/arm64；有 `images/<arch>/` 就 docker load，否则从镜像仓库 pull。
4. 生成/复用 `config/deploy.env`（默认装法含 DB_PASSWORD、MEILI_MASTER_KEY；`--only-server` 不生成这两个）。
5. 默认装法起 postgres → meilisearch → server，等 healthcheck 通过；`--only-server` 只起 server。
6. 装本机守护进程（Linux / macOS）：用登录码向服务端换预创建「管理员电脑」的安装配置，再执行服务端的安装引导；已装过则用现有配置重装（= 升级，会重启服务）。`--no-daemon` 跳过，`--only-server` 也跳过。
7. 输出访问地址、登录码、守护进程状态、配置路径、buildId、睡眠提示。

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
| `BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB` | 否 | 只决定重建批次：≥4096 用 64 MiB / 4096 篇，否则 16 MiB / 1000 篇。按 Meili 容器的内存上限填 |
| `BEECODEAI_SERVER_GITEA_*`、`BEECODEAI_SERVER_OIDC_*` | 否 | 接入外部 Gitea 用，见 §4 |

数据库和搜索若在自定义 Docker 网络上（不在默认 bridge），在 `config/deploy.env` 里加：

    EXTERNAL_NETWORK=shared

装完安装器会 POST `/api/server/health`（最长 120 秒）确认就绪：`ready` 为 true 且搜索不是 `unavailable` 才打印结果；连不上会打 server 日志并退出码 1。

**模式由本次命令决定**：不带参数是默认装法（内置数据库），带 `--only-server` 是外部数据库。外部数据库部署升级时必须照样带 `--only-server`；不带参数会切回默认装法，数据源改变、原数据不会迁移。安装器检测到模式切换时会打印提示，但不会阻断。切换时 `docker compose up --remove-orphans`（podman 下是 `podman compose up --remove-orphans`）会把上一次由本安装器创建的 PostgreSQL / Meilisearch 容器移除（数据卷保留）；切回默认装法会复用原来的命名卷。

## 3. 运维

    cd ~/deploy/beecodeai-<deployment>
    docker compose ps
    docker compose logs -f
    docker compose down

（podman 承载时把上面的 `docker compose` 换成 `podman compose`。）

`compose.yaml` 是字面量（`name:` 与所有 `environment` 值已展开），不需要 `--env-file` 或 `-p`。手工 `docker compose up -d` 等价于安装器启动。

## 4. 外部 Gitea

Gitea 不在安装器管理范围，由使用方手工部署。BeeCodeAI 只做接入：地址、服务令牌、OIDC 客户端 ID / 密钥填在 `config/server.env`（或登录后在「系统管理 → Git 配置」里改，改完立即生效）。登录源、回调地址、组映射的完整步骤见 [gitea-integration.md](./gitea-integration.md)。

### 4.1 手工部署（PostgreSQL）

推荐直接用官方镜像 + 外部 PostgreSQL。数据库配置只写在 `app.ini`，不要再设 `GITEA__database__*` 环境变量——两处写会互相覆盖。

1. 建库与角色（口令自行生成；角色只拥有自己的库）：

   ```sql
   CREATE ROLE gitea LOGIN PASSWORD '<口令>';
   CREATE DATABASE gitea OWNER gitea;
   ```

2. `app.ini` 的 `[database]`：

   ```ini
   [database]
   DB_TYPE = postgres
   HOST = <PG 主机>:5432
   NAME = gitea
   USER = gitea
   PASSWD = <口令>
   SSL_MODE = disable
   LOG_SQL = false
   ```

3. 数据目录先建好 Git SSH 目录并交给容器用户，避免删用户/同步公钥时报 `authorized_keys.tmp: permission denied`：

   ```bash
   mkdir -p <数据目录>/git/.ssh
   chown -R 1000:1000 <数据目录>/git
   chmod 700 <数据目录>/git/.ssh
   ```

4. 启动容器（与 Server、PostgreSQL 同一 Docker 网络；数据目录必须 bind mount）：

   ```bash
   docker run -d --name <容器名> --restart unless-stopped \
     --network <网络> \
     -p <HTTP 端口>:3000 -p <SSH 端口>:22 \
     -v <数据目录>:/data \
     -e GITEA__server__ROOT_URL=<访问地址>/ \
     -e GITEA__server__DOMAIN=<域名> \
     -e GITEA__server__SSH_DOMAIN=<域名> \
     -e GITEA__server__SSH_PORT=<SSH 端口> \
     -e GITEA__server__SSH_LISTEN_PORT=22 \
     -e GITEA__actions__ENABLED=true \
     -e GITEA__security__INSTALL_LOCK=true \
     gitea/gitea:1.27.3
   ```

5. `[security] SECRET_KEY` 必须显式设置（随机值）。为空时 Gitea 使用公开默认常量；它只用于加密 `secret` 等数据库字段。

6. 健康检查：`curl -fsS <访问地址>/api/healthz`。

### 4.2 从 SQLite 迁移到 PostgreSQL

Gitea 没有跨数据库迁移命令；用官方 `dump` 的 `--database` 选项生成目标方言的 SQL，再导入空库。

1. 停 Gitea，确保 SQLite 不再写入；备份 `app.ini` 和原始容器参数。

2. 用同一镜像一次性 dump：

   ```bash
   docker run --rm --user 1000:1000 \
     -v <数据目录>:/data -v <临时目录>:/dump \
     gitea/gitea:1.27.3 gitea dump \
     -c /data/gitea/conf/app.ini -d postgres \
     --skip-repository --skip-log --skip-index --skip-lfs-data \
     --skip-attachment-data --skip-package-data \
     -f /dump/gitea-dump.zip
   ```

3. 建空库（见 4.1 第 1 步）后导入：

   ```bash
   unzip -p <临时目录>/gitea-dump.zip gitea-db.sql \
     | docker exec -i <PG 容器> psql -U <角色> -d <库> -v ON_ERROR_STOP=1   # podman 下把 docker 换成 podman
   ```

4. 把 `app.ini` 的 `[database]` 改为 PostgreSQL，按 4.1 重建容器并启动。

5. 校验：`version` 表、逐表行数、用户/仓库/PR/令牌/runner、clone/push、Actions。

6. 回滚：保留迁移前的 `app.ini` 和 SQLite 文件；启动失败就改回 SQLite 配置、重建容器。确认稳定前不要删 SQLite 文件。

迁移后 Gitea 数据分两处：`/data`（仓库、附件、JWT/SSH 等文件）+ PostgreSQL（用户、仓库元数据、PR、token、runner 等）。备份必须同时覆盖，只快照 `/data` 会漏数据库。

`[security] SECRET_KEY` 为空时使用的是公开默认常量；补随机值前必须先用旧值把 `secret` 等加密字段重新加密，否则 Actions secrets 无法解密。

## 5. 升级与回滚

升级：用新构建离线包里的 `./install-quick.sh` 重跑（在线装法就是重跑下载的那条命令）。`config/` 与命名卷保留，`compose.yaml` 重新生成。外部数据库部署重跑时必须照样带 `--only-server`；不带参数会切回默认装法（内置数据库），安装器会提示数据源变化，原数据不会自动迁移。

PostgreSQL 大版本变更（17 → 18）不属于"重跑安装器"：数据目录格式不兼容，必须按 §5.1 手工迁移。18 打开卷里的 17 数据会直接拒绝启动，不会起一个空库。

注意 `SERVER_BUILD_ID` 是在启动容器**之前**写进 `config/deploy.env` 的（`install-quick.sh` 的配置生成段），所以升级失败时它已经是新 buildId，不能拿它当「最后成功版本」。回滚以镜像和离线包为准。

本机守护进程：`--only-server` 重跑不装也不升级它。要升级就用服务端下发的引导脚本（已装过 = 用现有配置重装，等于升级）：

    curl -fsSL <访问地址>/install.sh -o /tmp/beecodeai-daemon.sh && bash /tmp/beecodeai-daemon.sh

回滚：用上一个离线包重跑。server 镜像、daemon 制品、APK 都随包回退；数据库迁移不做自动降级，跨迁移回滚必须用备份恢复。Meilisearch 数据目录在容器启动时随镜像升级（`MEILI_UPGRADE_DB`），升级后旧镜像无法打开；搜索索引可重建，回滚时删除 `beecodeai-<deployment>_meilisearch-data` 卷，再从搜索管理页重建索引（外部 Meili 由维护方处理，索引名不变即可重建）。

### 5.1 PostgreSQL 大版本升级（17 → 18）

镜像大版本变了，数据目录格式不兼容，必须手工迁移；安装器不做迁移，也不做检测。

1. 17 还在运行时导出（`pg_dump` 自带一致性快照）：

       docker exec beecodeai-postgres-<部署代号> pg_dump -U beecodeai -Fc beecodeai > pre-pg18.dump

   确认非空；宿主没有 PG 客户端时用容器校验：

       ls -l pre-pg18.dump
       docker run --rm -i postgres:18.7-bookworm pg_restore -l < pre-pg18.dump | head

2. 停服务：`docker compose down`
3. 确认 dump 可用后删旧卷：`docker volume rm beecodeai-<部署代号>_postgres-data`
4. 用新离线包重跑安装器：18 新库建在卷内 `18/docker`
5. 灌数据：

       docker exec -i beecodeai-postgres-<部署代号> pg_restore -U beecodeai -d beecodeai --clean --if-exists < pre-pg18.dump

6. 验证：登录、任务与评论条数、附件下载、搜索重建。
7. 回滚：先 `docker volume rm beecodeai-<部署代号>_postgres-data`（不删 18 卷，17 装不进去，会报 `initdb: directory ... exists but is not empty`），再用上一个离线包重装并灌回 dump。

## 6. 旧镜像清理

升级后旧 `beecodeai-server:<buildId>` 镜像不会自动删。离线包根目录带了这个工具：

    sudo ./cleanup-server-images.sh          # 默认保留最近 3 个

在线安装没有离线包时，用等价命令：

    docker images 'beecodeai-server:*' --format '{{.CreatedAt}}	{{.Repository}}:{{.Tag}}' | sort -r | awk 'NR>3 {print $2}' | xargs -r docker image rm

## 7. 备份

离线包根目录的 `backup/` 是参考脚本（`backup.sh`、`backup.env.example`、`README.md`），不随安装流程安装，也不进 App。备份存到哪里、怎么加密因人而异：按 [deploy/backup/README.md](../deploy/backup/README.md) 复制脚本、改配置，自己决定用 systemd timer 还是 cron 定时。

脚本一次快照覆盖 Server 数据库、附件、部署配置、Gitea（`/data` 与 `pg_dump` 的库）与守护进程状态；恢复步骤、Gitea 成对恢复的注意点和隔离演练方法都在同一份 README 里。

## 8. 排障

- `/dl` 404：确认镜像内 `/app/server-artifacts/<buildId>/metadata.json` 存在，且 `BEECODEAI_SERVER_ARTIFACTS_DIR` 指向它。
- 安装器报镜像缺失：离线包 `images/<arch>/` 不完整；在线检查 `IMAGE_REGISTRY` 和 TCR 凭据。
- 端口冲突：改 `config/deploy.env` 的 PORT 后重跑安装器（或加 `--port`）。
- 访问地址不对：加 `--public-url` 重跑。
- 登录码无效：已经有管理员了，用原账号登录。
- 守护进程没起来：看安装结束给的日志（Linux `sudo journalctl -u beecodeai-daemon-<代号> -n 100`；macOS `~/.beecodeai-<代号>/logs/`），修好后重跑同一条命令补装。
- `--only-server` 报「服务端没有就绪」：先看 `docker compose logs server`（podman 环境用 `podman compose logs server`）。数据库连不上多半是 `config/server.env` 的 URL 或 `EXTERNAL_NETWORK` 不对；搜索连不上看 `BEECODEAI_SERVER_MEILISEARCH_*` 与 Meili 侧的可达性。
- 搜索重建慢 / 增量索引慢：先看容器 swap（`docker exec <meili> cat /sys/fs/cgroup/memory.swap.current`；podman 下把 `docker exec` 换成 `podman exec`），非 0 就是索引缓冲被换出。每个索引线程固定预留 150 MiB，所以有内存上限时 `MEILI_MAX_INDEXING_THREADS` 不要超过「上限 × 40% ÷ 150 MiB」；同时让 `memswap_limit` 等于内存上限。重建批次随 `BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB` 调整。同一台机器上多个部署共用一个外部 Meilisearch 时不要同时重建。

## 9. 从旧组件安装器迁移

旧布局（`release/` + `config/components/`）不自动迁移，按下面做一次（迁移与运维部署由单独任务执行）：

1. 记回滚点：`docker inspect beecodeai-server-<d> --format '{{.Config.Image}}'`，旧 `release/` 不动。
2. `sudo chown -R <安装用户>: ~/deploy/beecodeai-<d>/config`（旧安装器以 root 创建，普通用户读不到）。
3. 写两份配置：
   - `config/server.env`（0600）：只放 `BEECODEAI_SERVER_*`。把 `config/components/server/server.env` 与 `config/components/gitea/gitea.output.env` 的值按 server 键名搬过来：`SERVER_DATABASE_URL`→`BEECODEAI_SERVER_DATABASE_URL`、`MEILISEARCH_*`→`BEECODEAI_SERVER_MEILISEARCH_*`、`GITEA_*`→`BEECODEAI_SERVER_GITEA_*`、`GITEA_OIDC_CLIENT_SECRET`→`BEECODEAI_SERVER_OIDC_CLIENT_SECRET`。
   - `config/deploy.env`：追加 `EXTERNAL_NETWORK=<旧 SERVER_EXTRA_NETWORK 的值>`。**安装器是从 `config/deploy.env` 读这个键的，写进 `server.env` 不生效**——少了它 compose 不会接上 `shared` 网络，server 连不上外部 PG / Meili。
4. `docker rm -f beecodeai-server-<d>`：同名容器属于旧 compose 项目，不删会报 `Conflict. The container name ... is already in use`。附件卷与旧镜像保留。
5. 新包内跑 `bash install-quick.sh --deployment <d> --only-server`。
6. 核对 health、迁移条数、逐表计数、`docker inspect` 的 env 与迁移前差异，再删旧 `release/` 与 `config/components/`。
