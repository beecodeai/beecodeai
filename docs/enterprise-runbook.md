# 艺爪编程企业版 · 部署与运维手册（RUNBOOK）

> 本手册随企业离线包交付，包根文件名为 `RUNBOOK.md`。按本手册可完成 Server 与 daemon 的部署、升级、回滚、排障与数据清理。
> 版本口径：Build ID = YYYYMMDDHHMMSS-<12 位 git sha>，不引入 semver / Release Notes。
> 一条链：交付离线包 → 客户 Server（Docker，静态托管 /dl）→ 客户端电脑一行命令装 daemon → 之后界面点「升级」（root host 每 10s sync，失败自动回滚）。
> 命令均可直接复制；<...> 为占位符。遇到问题请联系交付对接人。

## 0. 前提与角色

- 交付/运维工程师：部署 Server、升级与排障、按需首装 daemon。
- 企业管理员：浏览器建 Computer、复制一行安装命令、在电脑详情点「升级」。
- 网络前提：**客户端设备（浏览器/App）能访问 Server；Daemon 能出站访问 Server。** Daemon 只绑 loopback、主动出站，无需在客户网络开放任何入站端口。**Tailscale 可选**：客户内网走局域网地址即可，Tailscale 只用于远程运维。
- 分发通道：离线交付（U 盘 / 预装物理机）；无 CDN / 对象存储 / 制品鉴权 / 防下载。
- Server 平台：仅 Linux + Docker（含 compose v2）；客户端：Linux / macOS / Windows。

## 1. 离线包内容与校验

### 1.1 包内文件清单

交付的离线包目录 `beecodeai-enterprise-<buildId>/` 包含：

```text
deploy.sh                    部署入口（一键 install/upgrade/status/uninstall；也支持单组件）
components/                  组件目录：lib/ + postgres/ + meilisearch/ + server/ + gitea/
  */compose.yaml             静态 compose 文件（共享网络、卷名、健康检查）
  */install.sh               组件安装器（install / upgrade / status / uninstall）
docker-install               Ubuntu 上自动安装 Docker Engine + Compose v2（阿里云镜像）
server.docker                Server 镜像（gzip 归档，docker load 可加载）
images/                      依赖镜像：PostgreSQL 17 / Meilisearch / Gitea / act_runner / job 镜像
server-artifacts/<buildId>/  客户端 daemon / APP 制品目录，Server 静态托管在 /dl
backup/                      可选企业自动备份组件
SHA256SUMS                   全包校验清单
RUNBOOK.md                   本手册
```

### 1.2 校验与拷贝

收到离线包后先校验完整性，全部 OK 再使用：

    cd beecodeai-enterprise-<buildId>
    sha256sum -c SHA256SUMS

把整个目录拷到 U 盘 / 预装物理机，现场解压。没有 CDN / 对象存储 / 自定义下载 API；已预装 Docker Engine + Compose v2 时断网可安装（依赖镜像已内置）；未装 Docker Engine / Compose v2 时 `docker-install` 需要访问 mirrors.aliyun.com。

## 2. Server 部署与升级

### 2.1 前提

- Linux 宿主机（Ubuntu），数据目录所在分区剩余不少于 2 GiB。Docker Engine + Compose v2 未安装时，`deploy.sh` 会自动调用包内 `docker-install`（阿里云 Docker CE 镜像，需要能访问 mirrors.aliyun.com）；完全离线的主机请先预装 Docker Engine + Compose v2。
- 客户端设备能访问 Server；Daemon 能出站访问 Server（同一局域网、同一 Tailscale / VPN 或公网均可，见 §0）。
- 端口（默认 9630）空闲。
- 复用已有 PostgreSQL 17 / Meilisearch 时用 external 模式（见 2.5），不在本机启动依赖容器。
- 默认数据目录 `~/deploy/beecodeai-<代号>`（`--data-dir` 可覆盖），目录内文件不带代号。

### 2.2 首装

    cd beecodeai-enterprise-<buildId>
    sudo ./deploy.sh

完整参数见 `./deploy.sh --help`（--deployment / --port / --public-url / --data-dir / --skip-meilisearch / --no-gitea / --gitea-http-port / --gitea-ssh-port / --gitea-root-url / --external-env-file / --external-network / --attachment-volume）。

默认安装 PostgreSQL + Meilisearch + Server + Gitea（`COMPONENTS=postgres,meilisearch,server,gitea`）。Gitea 不需要时首装加 `--no-gitea`；已有部署始终按 `COMPONENTS` 执行，后续不能用 `--no-gitea` 删除 Gitea。单组件操作：

    sudo ./deploy.sh postgres install|status|uninstall
    sudo ./deploy.sh postgres create-db --deployment <代号> --database <db> --user <role> [--password-env <name>|--password-file <path>] [--reset-password]
    sudo ./deploy.sh meilisearch install|upgrade|status|uninstall
    sudo ./deploy.sh server install|upgrade|status|uninstall [--image <buildId>] [--clear-gitea]
    sudo ./deploy.sh gitea install|upgrade|status|uninstall|configure-oidc [--database-*] [--root-url <url>]

组件共用同一份 `<data-dir>/deploy.env`、同一个网络和同一组卷；组件命令只动自己那一份 compose，不会顺带重建其它组件。

- 不传 `--public-url` 时自动探测：**优先 Tailscale MagicDNS 名称**（`tailscale status --json` 的 `Self.DNSName`），没有 Tailscale 时用默认路由地址（通常局域网 IP）。`PUBLIC_URL` 只影响生成的邀请/重置/OIDC 链接；Server **监听 0.0.0.0（所有网卡）**，不会因为地址变化或客户端走另一个网络而连不上。需要固定地址/域名时再传 `--public-url`。
- 首装结束会**先打印 `Access URL`（通常是 MagicDNS 地址）**；如果还有另一个可达地址，会再打印 `Tailscale URL` 或 `LAN URL`，打开能通的那个即可。只有一个地址时就是它。默认部署 `default`、端口 `9630`；需要自定义时再加 `--deployment` / `--port` / `--public-url`。
- 脚本自行提权（root / sudo / su）；首装生成 DB 密码、Meilisearch master key、凭据加密主密钥（`SECRET_KEY`）与 8 位 bootstrap code，写入 <data-dir>/deploy.env（0600），只打印 bootstrap code。升级时为空才生成、已有值（含运维手填）原样保留。
- 只 docker load 包内镜像，Compose 用 pull_policy: never；已预装 Docker Engine + Compose v2 时断网可装（未装 Docker Engine / Compose v2 时 `docker-install` 需要访问 mirrors.aliyun.com）。
- 把包内 server-artifacts/<buildId>/ 以「先写 <buildId>.staging 再原子 rename」复制到 <data-dir>/server-artifacts/，容器只读挂载并由 Server 静态托管在 /dl。

验收：

    curl -sS -X POST -H 'content-type: application/json' -d '{}' http://<host>:9630/api/server/health
    curl -sS -o /dev/null -w '%{http_code} %{content_type}\n' http://<host>:9630/dl/<buildId>/metadata.json
    # 期望 200 且 content-type 非 text/html

浏览器打开输出的 `Access URL`（或追加的 Tailscale/LAN URL），用 bootstrap code 创建首位管理员。

### 2.2.1 交付预置：DeepSeek Harness + DeepSeek + 智能体

产品**没有自动默认引擎**：新建智能体时引擎初始为空，必须按该电脑已装引擎手选。因此对外说的「默认 DeepSeek Harness + 官方 DeepSeek」由**交付预置**保证。首装 Server、装好 daemon 后：

1. 在「电脑」页给目标电脑安装 **DeepSeek Harness** 引擎。引擎装在 daemon 用户的 `~/.local/bin`，daemon 主机需要能访问镜像源（见 §3.7）。
2. 在「模型」页新建供应商 **官方 DeepSeek**：填客户自备的 API Key；Anthropic 兼容地址填 `https://api.deepseek.com/anthropic`，OpenAI 兼容地址填 `https://api.deepseek.com/v1`；保存后**跑一次真实调用**确认可用。
3. 在「智能体」页新建一个使用 **DeepSeek Harness + DeepSeek 模型**的智能体（例如「程序员」）。

> 这是交付预置动作，不是产品自动默认。完全离线（装不上引擎、连不上模型 API）时，需先解决网络或预装引擎。

### 2.3 升级

带新离线包到现场，解压后按部署代号重跑；未显式给出的参数从已存的 deploy.env / external.env 复用：

    sudo ./deploy.sh
    # 自定义部署代号：sudo ./deploy.sh --deployment <代号>

- 按 `COMPONENTS` 顺序升级各组件：PostgreSQL、Meilisearch、Server、Gitea；每个组件只重建自己的容器，数据卷和共享网络不动。external 模式只跑 Server，如需刷新外部配置，重跑时加 `--external-env-file`。
- Server 新 build 先以 compose override 启动，health 通过后才把 `SERVER_BUILD_ID` 写进 deploy.env；health 失败时 deploy.env 仍记旧版本，可直接重跑。
- Gitea 升级复用现有数据、管理员和 service token；`act_runner` 重新注册但保留 `/data`。
- **附件卷**：默认固定为 `beecodeai-<代号>-server-attachments`。升级时复用已存在的卷，不存在才创建；不做卷数据迁移。可用 `--attachment-volume <name>` 指定并复用已有卷（写入状态文件，后续升级沿用）。
- 迁移清单 / 语义随版本演进，以该版本 Server 镜像内置的 migration 为准；本手册不逐条列举。
- 新 daemon build 目录追加到 <data-dir>/server-artifacts/，旧 build 保留（支持降级/修复与旧客户端）。


### 2.4 回滚 / 状态 / 卸载

    # 回滚 Server：旧镜像仍在本机，把 image 指回旧 buildId（会同步 deploy.env 的 SERVER_BUILD_ID）
    sudo ./deploy.sh server upgrade --deployment <代号> --image beecodeai-server:<旧buildId>
    # 其它组件同理：postgres/meilisearch/gitea upgrade --image <旧镜像>（只对本次调用生效）

    sudo ./deploy.sh status                 # 逐组件状态 + COMPONENTS/WITH_GITEA 一致性
    sudo ./deploy.sh postgres status
    sudo ./deploy.sh gitea status
    sudo ./deploy.sh uninstall              # 只删容器/网络，保留数据卷、制品目录、状态文件

- `postgres create-db` 默认只建角色/库，不改已存在角色的口令；带 `--reset-password` 才 `ALTER ROLE`。重置后安装器会把口令写回 `DB_PASSWORD` / `GITEA_DB_PASSWORD`，并用**当前正在运行的镜像**重建对应消费者（Server 或 Gitea），不会把回滚过的镜像换回包内默认版本。
- `server install` 未显式传 `--meilisearch-endpoint-file` 时，默认读取 `<data-dir>/endpoints/meilisearch.env`；先 `meilisearch install` 再 `server install` 即可，不需要手工拼参数。
- `status` 的 `Server version` 是**最后一次成功升级**的版本；health 失败时不会推进版本。
- `status` 会显示 `WITH_GITEA` 与 `COMPONENTS` 是否一致；Server 有 `GITEA_URL` 但本部署没有 gitea 时只提示，不自动清。
- 顶层 `uninstall` 会逐个把组件从 `COMPONENTS` 去掉（最终为空），并置 `WITH_GITEA=0`；卸载后重新 `install` 会按默认栈重装，可用 `--no-gitea` / `--skip-meilisearch` 跳过。
- 推荐回滚：用旧离线包重跑 `sudo ./deploy.sh`；只回滚某个组件时用上面的 `--image`。
- 回滚 Server 不回滚数据库 migration；需要数据回退时按备份恢复。

升级会保留旧 Server 镜像供回滚使用，**不会自动删除**。升级并确认无需回滚后，在 Server 宿主机手工执行包内的清理脚本：

    sudo KEEP_IMAGES=3 ./cleanup-server-images.sh

脚本按创建时间保留最近 `KEEP_IMAGES` 个 `beecodeai-server:*` 镜像（默认 3），删除其余未被容器引用的旧镜像；仍被容器引用的会跳过。该步骤是升级后的手工运维动作，`deploy.sh` 不会自动调用。

### 2.5 复用外部 PostgreSQL / Meilisearch（external 模式）

企业已有 PostgreSQL 17 / Meilisearch 时，用 `--external-env-file` 复用；脚本只创建/管理本部署的 Server 容器与附件卷，不创建、不启动、不删除、不升级外部依赖。该模式在首装时选定，之后不可切换。

外部 env 文件里除下列保护键外的 `BEECODEAI_SERVER_*` 都会透传到 Server 容器（同键后写覆盖前写）；非该前缀的键忽略。可用它设置 `BEECODEAI_SERVER_DATABASE_POOL_MAX`、`BEECODEAI_SERVER_TASK_TTL` 等运行参数，升级不丢。

    BEECODEAI_SERVER_DATABASE_URL=postgresql://<user>:<password>@<host>:5432/<db>
    # 以下三项可选；缺省时搜索降级，之后可在 App 内配置。
    BEECODEAI_SERVER_MEILISEARCH_URL=http://<host>:7700
    BEECODEAI_SERVER_MEILISEARCH_API_KEY=<key>
    BEECODEAI_SERVER_MEILISEARCH_INDEX=tasks
    # 任意其它 Server 运行参数，例如：
    BEECODEAI_SERVER_DATABASE_POOL_MAX=20
    BEECODEAI_SERVER_TASK_TTL=0

保护键（由 deploy.sh 拥有，写了会被忽略并在 stderr 告警）：`BEECODEAI_SERVER_PUBLIC_URL`、`BEECODEAI_SERVER_INTERNAL_URL`、`BEECODEAI_SERVER_HOST`、`BEECODEAI_SERVER_PORT`、`BEECODEAI_SERVER_ATTACHMENT_DIR`、`BEECODEAI_SERVER_ARTIFACTS_DIR`、`BEECODEAI_SERVER_BACKUP_STATUS_DIR`、`BEECODEAI_SERVER_DEPLOYMENT`、`BEECODEAI_SERVER_BOOTSTRAP_CODE`、`BEECODEAI_SERVER_SECRET_KEY`、`BEECODEAI_SERVER_ENV`、`BEECODEAI_SERVER_WEB_ROOT`。`BEECODEAI_SERVER_DATABASE_URL` 与 `BEECODEAI_SERVER_MEILISEARCH_*` 不是保护键：它们就是 external 模式的输入。

Meilisearch 三项的**运行期生效优先级**是「App 数据库行 > 环境变量 > 默认值」：在 App 里保存过 Meili 配置后，文件里的值不再生效；清除 App 配置后回落到文件值。

    sudo ./deploy.sh install --deployment default --port 9630 \
      --public-url http://<可达地址>:9630 \
      --external-env-file /secure/beecodeai-server.env \
      --external-network shared

- `--external-env-file`：脚本校验 DB URL 为 postgres(ql)://、Meili URL 为 http(s)://，只把 `BEECODEAI_SERVER_*` 键写到 <data-dir>/external.env（0600），非该前缀忽略；运行期只读该副本。连接串与 key 不打印。
- `--external-network`：可选的已有 Docker 网络名；不传则创建/使用本部署网络 `beecodeai-<代号>`。外部 PG/Meili 必须能被 Server 按 env 中的 hostname 访问。
- compose 只含 Server 服务：无 postgres/meilisearch service、无依赖卷、无 depends_on；只 docker load server.docker。外部值中的 `$` 与单引号按 Compose 规则转义。

升级（按部署代号重跑；external 模式如需刷新外部配置，再加 `--external-env-file`）：

    sudo ./deploy.sh --deployment <代号>
    sudo ./deploy.sh --deployment <代号> --external-env-file /secure/beecodeai-server.env

- upgrade 只重建 Server；status 增加 `Dependencies:` 行（external / bundled）；uninstall 只删除本部署 Server 容器与网络，保留附件卷、制品目录、状态文件和外部依赖数据。
- external 模式下 Server 的 Gitea / OIDC 三项（`BEECODEAI_SERVER_GITEA_URL`、`BEECODEAI_SERVER_GITEA_SERVICE_TOKEN`、`BEECODEAI_SERVER_OIDC_CLIENT_SECRET`）在 `deploy.env` 中为空时会从 `external.env` 导入并写回（老部署的一次性迁移）；迁移后以 `deploy.env` 为准。要从新的 `external.env` 重新导入，先 `server install --clear-gitea` 再重跑；要长期停用 Gitea 集成，还需让 `external.env` 不再提供对应值。

### 2.6 排障

- 端口被占用：改用其他 --port，或先停冲突服务。
- 磁盘不足：清理 <data-dir> 或数据卷后重试。
- Server 不健康：docker ps 看 beecodeai-server-<deployment>，docker logs 看原因。
- Docker 装不上：`docker-install` 只支持 Ubuntu，且需要能访问 mirrors.aliyun.com；完全离线的主机请先预装 Docker Engine + Compose v2。
- 地址打不开：首装先打印 `Access URL`；有另一个可达地址时才追加 `Tailscale URL` 或 `LAN URL`，打开能通的那个；Server 监听 0.0.0.0。
- /dl 返回 404：确认 <data-dir>/server-artifacts/<buildId>/metadata.json 存在，且 metadata.buildId 等于目录名；非规范或不匹配的目录会被跳过。新增 daemon 版本后无需重启 Server（每次扫描制品目录）。
- 索引重建报 `task_timeout`：该等待上限固定为 10 小时，正常重建不会触发；一旦触发说明 Meilisearch 索引任务卡住，需排查 Meilisearch（而不是调参）。

### 2.7 数据目录、迁移与安全边界

默认数据目录 `~/deploy/beecodeai-<代号>`（`--data-dir` 可覆盖），目录内文件不带部署代号：

```text
~/deploy/beecodeai-<代号>/
├── deploy.env              # 0600，共享配置；含 DB 密码 / Meili key / 凭据加密主密钥 / bootstrap code
├── external.env            # 0600，external 模式的外部 Server 配置；bundled 模式为空文件
├── server-runtime.env      # 0600，Server 运行期 DB URL（bundled）或空（external）；不备份，可重建
├── endpoints/              # 0600，组件交接文件：meilisearch.env / gitea.env
├── server-artifacts/<buildId>/
└── gitea/                  # Gitea 数据（管理密码、仓库、runner 配置）
```

配置键按组件分组，统一在 `deploy.env`（0600）：

| 归属 | 键 |
|---|---|
| 部署级 | `DEPLOYMENT` `DATA_DIR` `COMPONENTS` `PUBLIC_URL` `PUBLIC_HOST` `PORT` `ATTACHMENT_VOLUME` `DB_PASSWORD` `GITEA_DB_PASSWORD` `GITEA_SSO_SOURCE_NAME` `OIDC_CLIENT_ID` `SKIP_MEILISEARCH` `EXTERNAL_DEPS` `EXTERNAL_ENV_FILE` `EXTERNAL_NETWORK` `INSTALL_USER` `NETWORK` `SERVER_NETWORK` |
| PostgreSQL | `POSTGRES_PUBLISH` |
| Meilisearch | `MEILI_MASTER_KEY` `MEILISEARCH_PUBLISH` |
| Server | `SERVER_BUILD_ID` `SECRET_KEY` `BOOTSTRAP_CODE` `MEILISEARCH_URL` `MEILISEARCH_API_KEY` `MEILISEARCH_INDEX` `GITEA_URL` `GITEA_SERVICE_TOKEN` `OIDC_CLIENT_SECRET` |
| Gitea | `WITH_GITEA` `GITEA_HTTP_PORT` `GITEA_SSH_PORT` `GITEA_DB_HOST/PORT/NAME/USER` `GITEA_DB_SSL_MODE` `GITEA_DB_NETWORK` `GITEA_ADMIN_USER/PASSWORD` `GITEA_OIDC_SECRET` `GITEA_RUNNER_TOKEN` `GITEA_RUNNER_ENABLED` `GITEA_ROOT_URL` `GITEA_DATA_DIR` |

镜像版本是离线包常量，不写进 `deploy.env`；`DATABASE_URL` 也不再落盘：bundled 由 `DB_PASSWORD` + 默认 PG 容器/显式 `--database-host` 生成到 `server-runtime.env`，external 只读 `external.env`。`GITEA_RUNNER_ENABLED=0/1` 由 `--no-runner` / `--runner` 双向控制。

- Docker 资源名固定：compose project `beecodeai-<代号>`；共享网络 `beecodeai-<代号>`（external）；附件卷 `beecodeai-<代号>-server-attachments`（`--attachment-volume` 可覆盖）、PostgreSQL 卷 `beecodeai-<代号>_postgres-data`、Meilisearch 卷 `beecodeai-<代号>_meilisearch-data`；容器 `beecodeai-postgres-<代号>`、`beecodeai-meilisearch-<代号>`、`beecodeai-server-<代号>`、`beecodeai-gitea-<代号>`、`beecodeai-runner-<代号>`。附件卷不自动删除，`uninstall` 只列不删。旧版本的 `_default` 网络会在首次升级成功后清理（无容器时）。
- **跨机导入 / 恢复数据库时，附件卷必须一起迁移**：附件字节在附件卷里、不在数据库里，只恢复 DB 会出现"任务里能看到附件、打开却提示不存在"。迁移后核对「`attachments` 行数 ↔ 附件卷文件数」与「`sizeBytes` 合计 ↔ 附件卷总字节」一致，才算迁移完成。
- 一个数据目录只放一个部署；脚本按当前命名读取部署文件，不猜测其它命名。
- 安全边界：`/dl` 与根路径 `/install.sh`、`/install.ps1` 是公开只读静态文件，不做鉴权、签名链接、CDN 或防下载；`deploy.env`、`external.env`、`server-runtime.env`、`endpoints/*.env` 含数据库 / Meilisearch / Gitea 密钥，权限 0600，不得外传。`server-runtime.env` 由 Server 安装器从 `DB_PASSWORD` 或显式 URL 重建，不进备份仓。
- 来源 IP：默认 `BEECODEAI_SERVER_CLIENT_IP_MODE=direct`（只取 TCP 对端，`x-forwarded-for` 客户端可伪造、默认忽略）。若 Server 置于反向代理之后，设 `internal-proxy`（随外部环境变量文件传入，非保护键），并要求代理**覆盖**而非追加 `X-Forwarded-For`，否则最左值可被客户端伪造；直连部署保持 `direct`。

**凭据静态加密与主密钥**

- `SECRET_KEY` 写在 `deploy.env`（0600），compose 以 `BEECODEAI_SERVER_SECRET_KEY` 注入 Server；`external.env` 里再放同名键会被忽略并告警，请统一改 `deploy.env`。应用（Server）全程只读该键，不写部署文件。
- `credentials.envText`、`credentialFiles.content`、`modelProviders.apiKey`、`serverConfigs.value`、`computers.computerToken`、`computers.enrollmentCode` 静态加密（`enc:aes:` 信封）。Server 启动、开始监听前做**只读 canary**（每张涉及表取一个密文深解，错钥/坏密文即启动失败、容器 unhealthy）；读取侧只接受密文，不做明文兼容。**恢复数据库备份时必须使用与该库对应的 `SECRET_KEY`**。
- 备份里是密文，主密钥不在备份内。**主密钥丢失 = 密文不可恢复**，请与数据库备份分开保管并做副本。
- 无在线轮换：主密钥泄露时停服后对库做一次离线重加密（旧钥解密、新钥重写）再起服；已导出的旧备份仍可被旧钥解开，换钥不等于止血。
- daemon materialize 会把明文凭据经 Server→Daemon 通道下发；生产必须使用 TLS 反代或 Tailscale/WireGuard，禁止裸 `http://` 局域网明文通道承载凭据。

### 2.8 closed Task 物化清理（Daemon 扫描）

Daemon 周期枚举本机 `tasks/*`，把 taskId 批量交给 Server 的 `daemon/task/cleanupCandidates` 判定；Server 只回答"该任务是否已关闭且超过 TTL"，Daemon 只删除 Server 明确返回的集合，再本地删除整个 `tasks/<taskId>`（含 `workdirs/`）。磁盘由 Daemon 自主回收，孤儿任务根与长期离线 Computer 恢复后都能被清理。

- 清理延迟默认 3 天：`BEECODEAI_SERVER_TASK_TTL=259200`（秒），由 Server 判定。
- `BEECODEAI_SERVER_TASK_TTL=0` 禁用清理：Server 对新 RPC 一律返回空集，不清理任何 closed Task。
- Daemon 每轮重新枚举本机根，天然幂等，失败只重试不推进状态。
- Btrfs Task 工作区内存在嵌套子卷时，Daemon 会在首次顶层删除失败后按最深优先顺序删除内部子卷，再重试顶层删除。
- 相关 Computer 离线不阻塞其它机器；该机恢复后自行扫描回收。
- 配置入口：`BEECODEAI_SERVER_TASK_TTL` 随 Server 环境变量传入；扫描周期是 Daemon 内部常量（5 分钟），不是用户配置面。企业部署的配置方式见 §2.5。

### 2.9 审计日志查询（auditEvents）

审计是 append-only 的运维日志，记录关键治理动作（`action` = RPC method、actor、target、`outcome`、来源 IP、requestId）；保留 **365 天**，由 Server 的独立保留 loop 按 `createdAt` 分批清理。直接查库（只读）：

```sql
-- 最近 7 天（时间戳为毫秒）
SELECT "createdAt","actorType","actorUserId","actorAgentId","actorName",
       "action","targetType","targetId","targetName","outcome","errorCode","sourceIp"
FROM "auditEvents"
WHERE "createdAt" >= (extract(epoch from now())*1000)::bigint - 7*24*60*60*1000
ORDER BY "createdAt" DESC, "id" DESC
LIMIT 100;

-- 按操作人（human 本人 / agent 的 owner）
SELECT * FROM "auditEvents" WHERE "actorUserId" = $1 ORDER BY "createdAt" DESC, "id" DESC LIMIT 100;

-- 按对象
SELECT * FROM "auditEvents" WHERE "targetType" = $1 AND "targetId" = $2 ORDER BY "createdAt" DESC, "id" DESC LIMIT 100;

-- 按动作与结果
SELECT * FROM "auditEvents" WHERE "action" = $1 AND "outcome" = $2 ORDER BY "createdAt" DESC, "id" DESC LIMIT 100;

-- 导出某时间窗
COPY (SELECT * FROM "auditEvents" WHERE "createdAt" >= $1 AND "createdAt" < $2 ORDER BY "id") TO STDOUT WITH CSV HEADER;
```

- 也可用 CLI（超管）：`beecodeai audit list --from <epoch-ms> --to <epoch-ms> --actor-user-id <n> --action <method> --outcome failure`；对应 RPC `audit/list`。
- **防篡改 / 备份**：拥有数据库写权限者可改 / 删审计行；等保 8.1.4.3 c) 的「保护、定期备份、避免未预期删除 / 修改 / 覆盖」由运维侧的数据库备份与最小权限承接，应用内不做 hash 链 / WORM / 签名。
- **回滚注意**：审计表 `auditEvents` 不是普通可回滚变更；回滚 = DROP 表 = 丢全部审计历史，上线后按运维变更流程处理。
- **可用性耦合**：审计与业务同库；B 类动作（凭证 / 模型 reveal 与物化、`audit/list`、`computer/runtimeInstall`）审计写失败即 fail-closed 报错，不会返回成功。

### 2.10 自动备份组件（宿主，按部署）

宿主自动备份组件（`deploy/enterprise/backup/`）与 Server 分开安装，每个部署一套。Server 容器只读挂载该部署的状态目录：

- 宿主状态目录：`/var/lib/beecodeai-backup/status/<部署>`；`deploy.sh` 按 `--deployment` 创建该目录（0755）并只读挂载到容器 `/var/lib/beecodeai-backup/status:ro`。
- 备份组件安装：`cd deploy/enterprise/backup && sudo ./install.py --deployment <部署>`；一台宿主可装多个部署，互不影响。
- 备份卷：交付装机 U 盘的 ③ 分区（ext4，卷标 `beecodeai-backup`，带哨兵 `.beecodeai-backup-volume`）；组件按 `/dev/disk/by-label/beecodeai-backup` 识别，插盘即可用。插盘后 `sudo ./install.py --init-repos --deployment <部署>` 会自动挂载、校验哨兵、初始化 restic 仓并卸载。
- 备份范围（一个 restic 仓）：Server DB、附件、`deploy.env` 与 Gitea（`WITH_GITEA=1` 时：git 仓库、Gitea DB dump、`app.ini`/jwt/ssh/admin-password）。每日 02:00 备份时 Gitea 有短暂停机窗口（停 → dump + 复制 → 起并做健康校验）。Gitea 单独卸载后 `WITH_GITEA=0`，备份自动跳过它。
- 状态契约（JSONL 事件、字段、错误码、进行中判定、多部署共享 USB 盘的串行规则）见 `deploy/enterprise/backup/README.md §状态目录契约`。
- 排障：`deploy/enterprise/deploy.sh status --deployment <部署>` 会打印备份状态目录、是否启用与最近一次运行文件。

## 3. daemon 安装与升级

### 3.1 新装（必须人工执行）

webapp → 电脑列表 → 新建 → 详情页安装面板给出一行命令。Linux / macOS：

    curl -fsSL '<serverUrl>/install.sh' -o /tmp/bcai-install.sh
    bash /tmp/bcai-install.sh --config '<配置码>'

Windows 用户主路径：详情页下载安装程序（保存为 `艺爪编程安装程序-<buildId>.exe`），双击安装，打开艺爪编程粘贴配置码。Windows 安装不需要管理员（安装器 `RequestExecutionLevel user`）、不触发 UAC；开机自启 Scheduled Task 归当前用户所有。默认以当前用户（Medium）运行，系统唤醒不需要管理员；只有控制面「以管理员权限运行」开关显式打开时，才弹一次 UAC 把任务改成 `HighestAvailable` 并重启为 High。
Windows 自动化（PowerShell，保留）：

    iwr '<serverUrl>/install.ps1' -OutFile $env:TEMP\bcai-install.ps1 -UseBasicParsing; if ($?) { powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\bcai-install.ps1 -Config '<配置码>' }

- --config 是 Server computer/installConfig 返回的 beecodeai_... 配置码（24h 有效），按敏感凭据处理：不写日志、不留长期 shell history，安装成功即清理。
- 引导脚本只下载平台包、校验 SHA-256、解出 beecodeai；`daemon install` 在非 root 时自行 sudo/su 提权（安装用户取自 SUDO_USER）。
- 显式固定端口（严格防火墙/固定复现场景）：

      bash /tmp/bcai-install.sh --config '<配置码>' --port 9701

  缺省不写端口，由 OS 随机分配，实际端口写入本部署 daemon.runtime.json。
- 离线包内（同目录有 metadata.json 与平台包）：bash install.sh --config '<配置码>' --deployment <代号>。
- 同一主机可并存多个部署：在线命令的部署代号由 Server 烧入；离线脚本加 --deployment <代号>。
- 完整参数见离线包内 install.sh --help。

### 3.2 升级

界面：电脑详情 → 有新版本时出现「升级」→ 可选具体版本（新→旧，≤10，支持降级/修复）。所有已登录 human 都可点，可离开页面。

机制：Server 置目标态 → root host 每 10s POST /api/daemon/hostSync 领取目标 → 下载校验 / 前检查 / 替换二进制 / 写服务定义 / reload / 重启 / 健康门禁 → 成功二次 sync 报 ok；失败自动回滚并报 failed。

- Server 按 metadata 中 target=<platform>-<arch> 显式挑选**裸 daemon 制品**：Linux tar.gz、macOS zip、Windows beecodeai-windows-x64.exe。
- Windows 用 beecodeai-windows-x64.exe 原地替换；只有首次安装用 install.ps1 按 target=windows-x64-setup 挑 beecodeai-windows-x64-setup.exe。
- Windows 自助升级只支持发布物含裸 daemon 制品（beecodeai-windows-x64.exe）的构建；不含裸 daemon 制品（无 hostSync）的早期构建不支持自助升级/降级。Server 对 Windows 目标要求 format=raw，非裸 daemon 按「制品缺失」置 failed，界面显示「升级失败，请重试」，不会执行 Setup。
- macOS 分支：reload = launchctl bootout + bootstrap，重启 = launchctl kickstart -k；候选二进制在 --version 之前以安装用户身份做 ad-hoc codesign（arm64 未签名二进制无法执行）。

手动触发一次 host run（排障用）：

    sudo systemctl start beecodeai-host-<代号>.timer          # Linux
    sudo launchctl kickstart -k system/com.beecodeai.host.<代号>   # macOS

### 3.3 查看状态与日志（用户态）

    beecodeai daemon status              # daemon 运行态 + host 在线 / 已装版本 / 最近错误 / 升级进行中
    beecodeai daemon logs -n 200         # 同时输出 daemon 与 host 日志
    beecodeai daemon status --json       # 机器可读
    beecodeai daemon inspect --data-root <dataRoot> --json   # 本部署服务定义（供 host 升级比对）

host 字段来源（各平台语义）：

- Linux：Host 在线 = beecodeai-host-<代号>.timer active；Host 已装版本 = <dataRoot>/bin/beecodeai --version；Host 最近错误 = 最近一次 host run 的 systemd Result + journal 应用输出末行（自动过滤 systemd 生命周期行；成功归零）；Host: 升级进行中 = 存在 bin/beecodeai.bak。
- macOS：Host 在线 = LaunchDaemon 已加载；Host 已装版本同 Linux；Host 最近错误 = launchd 末次退出码非 0 时取 host 的 .err.log 最后一行（launchctl print ... 的 last exit code，成功/从未退出归零）。
- Windows：没有独立 root host，host = 当前用户 Scheduled Task 启动的 native desktop host（beecodeai-desktop.exe --daemon-host），daemon 是其子进程。Host 在线 = Scheduled Task Running；已装版本 = 本机健康上报的 buildId；错误来源 = logs/daemon.log（host 与 daemon 共用），用 daemon logs 查看。

daemon logs 实际读取：

    # Linux：两个 systemd unit
    journalctl -u beecodeai-daemon-<代号> -u beecodeai-host-<代号>.service -n <N>
    # macOS：daemon stdout + host stdout + host stderr（失败原因在 .err.log）
    tail -n <N> ~/.beecodeai-<代号>/logs/beecodeai-daemon-<代号>.out.log \
                ~/.beecodeai-<代号>/logs/beecodeai-host-<代号>.out.log \
                ~/.beecodeai-<代号>/logs/beecodeai-host-<代号>.err.log
    # Windows：daemon 与 host 共用日志
    Get-Content "$env:LOCALAPPDATA\BeeCodeAI-<代号>\logs\daemon.log" -Tail <N>

### 3.4 Linux 本部署文件与服务管理

    ~/.beecodeai-<代号>/bin/beecodeai                  # daemon 二进制（owner=安装用户）
    ~/.beecodeai-<代号>/daemon-config.json              # 连接配置（0600）
    ~/.beecodeai-<代号>/daemon.runtime.json             # 运行期端口（无 secret）
    /etc/systemd/system/beecodeai-daemon-<代号>.service
    /etc/systemd/system/beecodeai-host-<代号>.service / .timer
    /usr/local/libexec/beecodeai-host-<代号>/beecodeai  # root host 副本（不随升级替换）
    /etc/beecodeai/beecodeai-host-<代号>.json           # root-owned 连接事实副本（0600）

    systemctl status beecodeai-daemon-<代号> beecodeai-host-<代号>.timer
    sudo systemctl restart beecodeai-daemon-<代号>
    sudo systemctl start beecodeai-host-<代号>.timer
    beecodeai daemon uninstall          # 移除 host+daemon 服务定义与部署目录二进制，保留配置/DB/tasks

### 3.5 macOS 本部署文件与服务管理

    ~/.beecodeai-<代号>/bin/beecodeai                       # daemon 二进制（owner=安装用户，ad-hoc 签名）
    ~/.beecodeai-<代号>/daemon-config.json                   # 连接配置（0600）
    ~/.beecodeai-<代号>/daemon.runtime.json                  # 运行期端口（无 secret）
    ~/.beecodeai-<代号>/logs/beecodeai-daemon-<代号>.out.log # daemon 日志
    ~/.beecodeai-<代号>/logs/beecodeai-host-<代号>.out.log   # host 日志（daemon logs 一并 tail）
    ~/.beecodeai-<代号>/logs/beecodeai-host-<代号>.err.log   # host 失败原因（daemon logs 一并 tail）
    /Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist # daemon：RunAtLoad + KeepAlive
    /Library/LaunchDaemons/com.beecodeai.host.<代号>.plist   # host：RunAtLoad + StartInterval=10，无 KeepAlive
    /usr/local/libexec/beecodeai-host-<代号>/beecodeai       # root host 副本（不随远程升级替换）
    /etc/beecodeai/beecodeai-host-<代号>.json                # root-owned 连接事实副本（0600）

host 以 root 运行、每 10s 跑一次 beecodeai-desktop --daemon-host --data-root ~/.beecodeai-<代号>（cwd=dataRoot）；daemon 以安装用户运行。

    launchctl print system/com.beecodeai.host.<代号>                # 查看 host（RunAtLoad / StartInterval / 无 KeepAlive）
    launchctl print system/com.beecodeai.daemon.<代号>              # 查看 daemon
    sudo launchctl kickstart -k system/com.beecodeai.host.<代号>    # 手动触发一次 host run
    sudo launchctl kickstart -k system/com.beecodeai.daemon.<代号>  # 重启 daemon
    codesign --verify --verbose=2 ~/.beecodeai-<代号>/bin/beecodeai # 校验已装二进制签名
    beecodeai daemon uninstall                                      # 移除 host + daemon 服务定义，保留数据与用户 config

### 3.6 Windows 本部署文件与服务管理（native host）

Windows 没有独立 root host 进程，也没有 systemd/launchd：host 就是桌面 native host（beecodeai-desktop.exe --daemon-host），由当前用户 Scheduled Task BeeCodeAI Daemon <代号> 登录启动，用 Job Object 持有 daemon（beecodeai.exe daemon run）进程树。host 固定、不随升级替换；升级只替换 beecodeai.exe。

本部署文件（Windows；安装用户 = 当前登录用户）：

    %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe  # native host（Velopack current，随桌面更新替换）
    %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\packages\                     # 已下载 nupkg
    %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\Update.exe                    # Velopack 更新器
    %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\daemon\beecodeai.exe  # daemon seed（首装复制来源）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\beecodeai.exe                         # daemon 二进制（hostSync 只替换它）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\deployment                            # 部署代号标记（无 BOM/换行）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\logs\daemon.log                       # daemon 与 host 共用日志（排障入口）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\beecodeai.exe.bak                     # 升级中未提交二进制（成功/回滚后删除）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\beecodeai-task.xml.bak                # 升级前旧 Task 定义（仅按需重注册时存在）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\.beecodeai-upgrade-*                  # 升级临时目录（每次收尾清理）
    %USERPROFILE%\.beecodeai-<代号>\daemon-config.json    # 连接配置（含 token）
    %USERPROFILE%\.beecodeai-<代号>\daemon.runtime.json   # 运行期端口（无 secret）
    %USERPROFILE%\.beecodeai-<代号>\host-settings.json    # { keepAwake, runAsAdmin }；系统唤醒与管理员模式

Scheduled Task：名称 BeeCodeAI Daemon <代号>；动作 %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\beecodeai-desktop.exe --daemon-host；触发 AtLogOn；当前用户、LogonType Interactive。`RunLevel` 默认 `LeastPrivilege`（新装零 UAC），管理员模式为 `HighestAvailable`；`IdleSettings.StopOnIdleEnd` 显式 false。Task 定义唯一来源是 beecodeai.exe daemon inspect --data-root %USERPROFILE%\.beecodeai-<代号> --json 的 service.content。

重跑 Setup 或 `daemon install` 时，若同名 Scheduled Task 的动作/参数与实际安装目录不一致（例如指向旧 root 的残留 task），CLI 会先停止该任务、再按当前安装目录重新注册；定义一致则不重复注册。`daemon install --json` 的结果中 `taskRegistered` 表示本次是否注册/重注册了 Scheduled Task。安装 hook 在已有 `daemon-config.json` 时只 `daemon stop`，不用已安装的（可能是旧版本的）daemon 重注册任务；无配置时才 `daemon install --no-start`（默认 Limited，不弹 UAC）。控制面「保存并重启」在管理员模式下会请求 UAC；普通模式不弹。

控制面「系统」：**保持系统唤醒**默认开，Windows host 持 `ES_CONTINUOUS|ES_SYSTEM_REQUIRED`（屏幕照常熄灭）；不需要 UAC，也不区分交流电/电池。**以管理员权限运行**默认关，打开/关闭各请求一次 UAC 并重启后台服务；任务 RunLevel 随之在 `LeastPrivilege` / `HighestAvailable` 间切换。

管理员模式要求当前 Windows 用户属于本机 **Administrators** 组（split token 里该组以 deny-only 出现也算）。标准用户**不能**通过输入另一个管理员账号密码启用：提权后的进程是那个管理员，数据根和任务用户会错，`InteractiveToken` 任务也起不来。控制面会对标准用户禁用开关并提示加入 Administrators，后端 `set_run_as_admin`/`repair_daemon` 也会拒绝。标准用户需要管理员能力时，先由运维把该用户加入 Administrators。

查看与手动操作（PowerShell）：

    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>' | Select-Object TaskName,State
    (Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>').Actions | Select-Object Execute,Arguments,WorkingDirectory
    Start-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>'     # 若 host 未在运行
    Get-Content "$env:LOCALAPPDATA\BeeCodeAI-<代号>\logs\daemon.log" -Tail 200
    & "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon status --json
    & "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" daemon inspect --data-root "$env:USERPROFILE\.beecodeai-<代号>" --json
    # 权限: 管理员 / 标准（Medium） / 受限（需要管理员权限）；管理员模式: 开/关

升级与回滚（与 Linux/macOS 共用 Server 控制面；native host 每 10s sync）：

- 成功：下载 beecodeai-windows-x64.exe 校验 sha256 → 前检查 --version/daemon inspect → 停 Job 进程树并等到全部退出 → 备份 beecodeai.exe.bak → 原子替换 → 按需重注册 Task → 重启 daemon（host 重新拉起自己的子进程，不是 Stop/Start-ScheduledTask）→ 健康门禁（buildId==目标、register 收敛、连续约 30s）→ 删 .bak。
- 失败/坏包：还原 .bak + 旧 Task XML + 重启，二次 sync 报 failed，界面保留到用户重试。
- 升级全程不替换 beecodeai-desktop.exe、不跑 Setup。默认 Medium 路径不需要管理员、不弹 UAC（安装用的 Setup 同样在当前用户态运行，不需要管理员）；管理员模式的任务以 High 运行，切换/修复管理员模式或修复 Highest 任务时才由用户显式触发一次 UAC。
- 开机自启任务归当前用户所有：默认 Limited 任务被删或定义漂移时，可在普通权限下重新注册修复；管理员模式 Highest 任务需要 High host 或控制面「修复管理员权限」的一次 UAC。若删任务后又重启、没有进程触发修复，则用界面「保存并重启」或 `daemon install` 修复。

### 3.7 编程引擎（Runtime）安装 / 升级的网络前提

daemon 按用户在 APP「电脑」页触发的安装/升级，把编程引擎装到 daemon 用户的 ~/.local/bin（Windows 为 %USERPROFILE%\.local），不随企业离线包分发。daemon 主机需要能访问：

| 引擎 | 来源 | 说明 |
|---|---|---|
| claude / codex / opencode / codebuddy / pi / deepseekharness / ccusage | https://registry.npmmirror.com | npm 包，安装命令内写死 --registry |
| goose | https://registry.npmjs.org | npmmirror 缺其平台二进制 |
| qwen | https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com | 阿里云 OSS 安装脚本 |
| kimi | https://code.kimi.com | 官方安装脚本与版本接口 |
| mimo | https://mimo.xiaomi.com + https://mimocode.cnbj1.mi-fds.com | 官方安装脚本与 FDS 版本接口 |
| Node 24（缺失时自动安装） | https://registry.npmmirror.com/-/binary/node/v24.21.0/ | 写死版本；内网需放行该 host |

- 内网放行建议：至少 registry.npmmirror.com；使用 goose 时加 registry.npmjs.org。
- daemon 主机已预装 Node 24 时不会触发 Node 自动安装；自动安装会把 node/npm/npx 落到同一个 ~/.local/bin，不写 shell rc。
- APP 显示每个引擎当前版本；有新版时显示「当前 → 目标」并提供【升级】，无新版显示【重装】。
- 上述 host 均不可达的完全离线环境无法在线安装/升级引擎，需要预装引擎或自建可达的 npm 镜像。

## 4. 回滚与排障

### 4.1 升级失败的自动回滚

- 替换前把当前二进制复制为 <dataRoot>/bin/beecodeai.bak（原子写）。**.bak 存在 = 有一次未提交的升级。**
- 后健康门禁要求 /api/daemon/status 可达、buildId == 目标、注册收敛，并稳定约 30s；失败则还原 .bak + 旧服务定义 + reload + restart，删除 .bak，二次 sync 上报 status=failed + lastError。
- host 在升级中途崩溃：下一次 run 启动自愈——有 .bak 时先跑健康门禁约 30s，不过则回滚并报 failed；通过则删除 .bak 视为上次已完成。
- 界面只显示「升级失败，请重试」；重试会重新置位目标。

### 4.2 排障动作

    beecodeai daemon status                 # Host 在线？已装版本？最近错误？是否升级进行中？
    beecodeai daemon logs -n 200            # host run 的逐条日志（含失败原因）
    curl -sS http://127.0.0.1:<port>/api/daemon/status   # 本机健康（port 来自 daemon.runtime.json）
    sudo systemctl restart beecodeai-daemon-<代号>
    sudo systemctl start beecodeai-host-<代号>.timer     # 立即再跑一次升级
    cat ~/.beecodeai-<代号>/bin/beecodeai.bak >/dev/null 2>&1 && echo '有未提交升级'

- **用户 config 缺失/损坏**：host run 会用 root 副本 /etc/beecodeai/beecodeai-host-<代号>.json 原子重写 daemon-config.json（owner=安装用户、0600），无需手工恢复。
- **制品缺失**：Server 清目标并置 failed，daemonLastError 提示制品缺失；确认新包已正确复制到 <data-dir>/server-artifacts/ 后重试。
- **端口被改回随机**：升级写服务定义会保留安装期显式端口（Linux：Environment=BEECODEAI_PORT；macOS：<key>BEECODEAI_PORT</key>）。若发现端口变了，Linux 检查旧 unit 是否还有该行（grep BEECODEAI_PORT /etc/systemd/system/beecodeai-daemon-<代号>.service）；macOS 检查 plist（plutil -extract EnvironmentVariables.BEECODEAI_PORT raw /Library/LaunchDaemons/com.beecodeai.daemon.<代号>.plist）。
- **资源档（CPU/内存/IO）跨升级**：资源档是该 daemon 版本内固定的代码常量，不是安装配置项。升级重写服务定义只保留显式 --port；CPU/内存配额以新版本常量值为准。需要固定资源策略时，应改代码常量并出对应版本，并在升级前记录核对。
- **升级后 daemon 仍非 root**：daemon 与 Agent 子进程以安装用户运行；host 以 root 运行但只做白名单动作。

### 4.3 零残留检查

    ls ~/.beecodeai-<代号>/bin/                      # 正常只有 beecodeai；不应有 .bak / 下载临时文件
    ls /etc/systemd/system/.beecodeai-daemon-*.tmp 2>/dev/null   # 不应有临时定义
    systemctl is-active beecodeai-daemon-<代号> beecodeai-host-<代号>.timer

macOS：

    ls ~/.beecodeai-<代号>/bin/                       # 正常只有 beecodeai；不应有 .bak / 下载临时文件
    ls /Library/LaunchDaemons/ | grep beecodeai       # 不应有 *.plist.bak
    launchctl print system/com.beecodeai.host.<代号>  # host 已加载
    launchctl print system/com.beecodeai.daemon.<代号> # daemon 已加载

Windows：

    Get-ChildItem "$env:LOCALAPPDATA\BeeCodeAI-<代号>" -Force | Where-Object { $_.Name -like '*.bak' -or $_.Name -like '.beecodeai-upgrade-*' }   # 应为空
    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>' | Select-Object TaskName,State                                        # Task 存在

## 5. 升级后验证（可复算）

Server 侧（人类会话）：

    POST /api/computer/status        { "id": <computerId> }   # online / installedBuildId / latestBuildId / syncStatus / lastError
    POST /api/computer/upgradeDaemon { "id": <computerId> }   # 置目标为最新版本

客户端（目标机）：

    beecodeai daemon status          # Host 在线 / Host 已装版本 / Host 最近错误
    beecodeai daemon logs -n 200     # 同时包含 daemon 与 host 日志
    curl -sS http://127.0.0.1:$(jq -r .port ~/.beecodeai-<代号>/daemon.runtime.json)/api/daemon/status
    ps -o user= -p "$(pgrep -f 'daemon run' | head -1)"   # 非 root
    ls ~/.beecodeai-<代号>/bin/                            # 无 .bak

macOS 客户端：

    beecodeai daemon status                                    # Host 在线 / Host 已装版本 / Host 最近错误
    launchctl print system/com.beecodeai.host.<代号>           # RunAtLoad=true / StartInterval=10 / 无 KeepAlive
    codesign --verify --verbose=2 ~/.beecodeai-<代号>/bin/beecodeai
    stat -f '%Su %Sp' ~/.beecodeai-<代号>/bin/beecodeai        # owner=安装用户、可执行
    ps -o user= -p "$(pgrep -f 'daemon run' | head -1)"        # 非 root

Windows 客户端：

    Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>' | Select-Object TaskName,State        # Running
    (Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>').Principal.RunLevel                  # 默认 LeastPrivilege；管理员模式 HighestAvailable
    (Get-ScheduledTask -TaskName 'BeeCodeAI Daemon <代号>').Settings.IdleSettings.StopOnIdleEnd  # False
    & "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai.exe" --version                                # == 目标 buildId
    Get-FileHash "$env:LOCALAPPDATA\BeeCodeAI-<代号>\beecodeai-desktop.exe" -Algorithm SHA256      # host 前后一致（固定不变）
    Get-ChildItem "$env:LOCALAPPDATA\BeeCodeAI-<代号>" -Force | Where-Object { $_.Name -like '*.bak' -or $_.Name -like '.beecodeai-upgrade-*' }   # 应为空

判据：installedBuildId == 目标 buildId、syncStatus == ok、lastError == null、daemon 进程非 root（Windows 默认 Medium；管理员模式为 High）、codesign --verify 通过、无 .bak/临时文件残留。

## 6. 内网 Gitea（默认包含）

适用场景：客户没有内网 Git，或需要交钥匙。默认一键全量包含 Gitea；客户已有 GitLab / Gitee 私有化 / 其他 Git 时，首装加 `--no-gitea` 只装 Server 栈，或走 external 模式。Gitea 与 PostgreSQL / Meilisearch / Server 是同一套部署里的独立组件：共用 `deploy.env`、网络和卷，但可单独安装、升级、卸载。

### 6.1 前提

- 宿主机有 Docker；一个可达的 PostgreSQL 17（Gitea 不再支持 SQLite）。数据目录里已有 SQLite 的 `app.ini` 或 `gitea.db` 时安装器直接报错，不迁移、不删除。
- HTTP / SSH 端口空闲（默认 13300 / 13322，可 `--gitea-http-port` / `--gitea-ssh-port` 覆盖，且不能与 Server 端口相同）。
- Runner 执行 CI job 需要挂载 docker.sock；生产使用前评估权限影响。`--no-runner` / `--runner` 是双向开关，持久化为 `GITEA_RUNNER_ENABLED=0/1`。

### 6.2 一键全量

    sudo ./deploy.sh install --public-url http://<可达地址>:9630

默认 `COMPONENTS=postgres,meilisearch,server,gitea`。Gitea root URL 默认 `http://<PUBLIC_HOST>:13300`；需要域名/TLS 时用 `--gitea-root-url https://git.example.com`（不再拒绝 https；证书链要能被 Gitea 容器信任）。`127.0.0.1` 时安装器会跳过 OIDC 登录源自动配置。一键安装会先用 `--skip-oidc` 装 Gitea，等 Server OIDC 就绪后再执行 `gitea configure-oidc`；跨机/跨部署时也可单独运行 `sudo ./deploy.sh gitea configure-oidc --deployment <代号> --server-public-url <Server URL>`。

`configure-oidc` 在同名登录源已存在时直接跳过；不存在时才创建并重启 Gitea 加载。跨机 Server 需要在该机器重跑 `server install --gitea-endpoint-file <data-dir>/endpoints/gitea.env`。旧版部署升级时 `GITEA_DB_HOST/PORT/NAME/USER` 会按内置 PostgreSQL 自动推导并写回，不需要手工改 `deploy.env`。

Gitea 安装成功后写 `WITH_GITEA=1`；备份组件据此决定是否把 Gitea 纳入 restic 仓。组件参数与单独安装细节见 [components/gitea/README.md](components/gitea/README.md)。

### 6.3 单独安装（共享 / 外部 PG）

    umask 077; printf '%s' '<password>' > /root/gitea-db.pw
    sudo ./deploy.sh postgres install
    sudo ./deploy.sh postgres create-db --deployment <代号> --database gitea --user gitea --password-file /root/gitea-db.pw

    sudo ./deploy.sh gitea install \
      --database-host <pg-host> --database-port 5432 \
      --database-name gitea --database-user gitea \
      --database-password-file /root/gitea-db.pw \
      --database-network <docker-network> \
      --root-url http://<可达地址>:13300 \
      --server-public-url http://<可达地址>:9630
    rm -f /root/gitea-db.pw

    # Server 已安装时，把 Gitea 端点交给 Server
    sudo ./deploy.sh server install --gitea-endpoint-file <data-dir>/endpoints/gitea.env

外部 PG 的 database/role 需客户 DBA 预创建；安装器只验证连接，不建库。密码用 `--database-password-file` / `--database-password-env` 交给 deploy.sh，写入 `deploy.env` 的 `GITEA_DB_PASSWORD`。`--database-network` 不传时用本部署网络；PG 在别的 Docker 网络时显式指定。

### 6.4 使用

1. 浏览器打开 `GITEA_ROOT_URL`，用 `admin` 和 `<data-dir>/gitea/admin-password`（0600）登录。
2. 建仓库；HTTPS 推送用 Web 生成的 access token，SSH 推送先上传公钥。
3. CI：仓库放 `.gitea/workflows/ci.yml`，push 触发；Runner 已注册为 online。

### 6.5 运行期网络前提

| 环节 | 需要公网 | 说明 |
|---|---|---|
| 安装（镜像、PostgreSQL 连接） | 否 | 镜像随离线包；PG 连接需预先可用 |
| job 镜像 | 否 | 随包预置 |
| actions/checkout 等 action | 默认是 | 受限出口改 `[actions] DEFAULT_ACTIONS_URL` |
| 模型 API | 是 | 私有化不等于完全离线 |

### 6.6 运维边界

- Gitea 数据由 `deploy/enterprise/backup` 在 `WITH_GITEA=1` 时一并备份；Gitea 使用外部 PostgreSQL 时 `WITH_GITEA=0`，其数据库由客户 DBA 备份。PostgreSQL 的备份/HA 归 PG 组件。
- `gitea uninstall` 只删容器，保留 `<data-dir>/gitea`、卷和共享网络；**不会**自动清 Server 的 `GITEA_*`。确认 Server 不再使用该 Gitea 后执行 `sudo ./deploy.sh server install --clear-gitea`；App 数据库里已保存的 Gitea 配置行需要在管理界面手动清理。
- Runner 挂载 docker.sock（CI job 可起容器）；生产按需改用 rootless / dind / 宿主机执行等模式。

艺爪编程支持 GitHub / GitLab / Gitee / Gitea 的 PR/MR 查看与合并；使用内网 Gitea 时同样可用。

### 6.7 客户端安装 / 配置 tea CLI（可选）

Gitea 官方 CLI 为 tea；在 daemon 主机（Agent 运行处）安装并登录后，可用它创建 / 查看 / 合并 PR。以 0.15.0 为例（各平台二进制与 sha256 见 https://gitea.com/gitea/tea/releases ）：

    curl -fsSLO https://gitea.com/gitea/tea/releases/download/v0.15.0/tea-0.15.0-linux-amd64
    curl -fsSL -o checksums.txt https://gitea.com/gitea/tea/releases/download/v0.15.0/checksums.txt
    sha256sum -c --ignore-missing checksums.txt
    install -m 0755 tea-0.15.0-linux-amd64 ~/.local/bin/tea
    GITEA_SERVER_TOKEN="$(cat /path/to/token)" ~/.local/bin/tea logins add \
      --name gitea --url http://<gitea>:13300/ --git-credentials
    ~/.local/bin/tea logins default gitea
    ~/.local/bin/tea logins list

- 登录时 --git-credentials 会注册 git credential helper，git HTTPS clone / push 免密。
- token 经环境变量 GITEA_SERVER_TOKEN 传入，避免进 argv；卸载用 tea logins delete gitea 再删二进制。
