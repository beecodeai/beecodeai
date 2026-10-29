# 艺爪编程企业版 · 部署与运维手册（RUNBOOK）

> 本手册随企业离线包交付，包根文件名为 `RUNBOOK.md`。按本手册可完成 Server 与 daemon 的部署、升级、回滚、排障与数据清理。
> 版本口径：Build ID = YYYYMMDDHHMMSS-<12 位 git sha>，不引入 semver / Release Notes。
> 一条链：交付离线包 → 客户 Server（Docker，静态托管 /dl）→ 客户端电脑一行命令装 daemon → 之后界面点「升级」（root host 每 10s sync，失败自动回滚）。
> 命令均可直接复制；<...> 为占位符。遇到问题请联系交付对接人。

## 1. 离线包内容与校验

### 1.1 包内文件清单

交付的离线包目录 `beecodeai-enterprise-<buildId>/` 包含：

```text
deploy.sh                    部署入口（无参；重跑 = 升级/收敛）
deploy.env.example           可选配置模板（默认零配置，不需要预建 deploy.env）
components/                  组件目录：lib/ + postgres/ + meilisearch/ + server/ + gitea/
  <c>/install.sh             组件安装器（无参；重跑 = 升级/收敛）
  <c>/compose.yaml           静态 compose 文件（网络、卷、健康检查）
  <c>/<c>.env.example        组件配置模板（端口/镜像/外部依赖）
docker-install               Ubuntu 上自动安装 Docker Engine + Compose v2（阿里云镜像）
server.docker                Server 镜像（gzip 归档，docker load 可加载）
images/                      依赖镜像：PostgreSQL 17 / Meilisearch / Gitea，以及独立 Runner 组件的 act_runner / job 镜像
server-artifacts/<buildId>/  客户端 daemon / APP 制品目录，Server 静态托管在 /dl
backup/                      可选企业自动备份组件
cleanup-server-images.sh     手工清理旧 Server 镜像
SHA256SUMS                   全包校验清单
RUNBOOK.md                   本手册
```

### 1.2 校验与拷贝

收到离线包后先校验完整性，全部 OK 再使用：

    cd beecodeai-enterprise-<buildId>
    sha256sum -c SHA256SUMS

把整个目录拷到 U 盘 / 预装物理机，现场解压。没有 CDN / 对象存储 / 自定义下载 API；已预装 Docker Engine + Compose v2 时断网可安装（依赖镜像已内置）；未装 Docker Engine / Compose v2 时 `docker-install` 需要访问 mirrors.aliyun.com。

## 2. 企业版部署与运维

### 2.1 一句话
```bash
cd /opt/beecodeai/beecodeai-enterprise-<buildId>
sudo ./deploy.sh
```

- 默认零配置：不预建 `deploy.env`、不建组件 env、不复制 `deploy.env.example`。
- `deploy.sh` 不接受任何参数/子命令；传参报错。
- 重复执行 = 升级/收敛；`./deploy.sh` 内部顺序：postgres → meilisearch → gitea（写 endpoint/token 和登录源）→ server（读 endpoint 启动），最后校验 discovery。
- 组件脚本也无参：`sudo ./components/postgres/install.sh`。

### 2.2 目录
源码仓：`deploy/enterprise/` 下有 `deploy.sh`、`deploy.env.example`、`components/{lib,postgres,meilisearch,server,gitea,gitea-runner}`。

离线包根：`deploy.sh`、`deploy.env.example`、`docker-install`、`cleanup-server-images.sh`、`RUNBOOK.md`、`SHA256SUMS`、`components/`、`images/*.docker`、`server.docker`、`server-artifacts/<buildId>/`、`backup/`。

运行时：

```text
beecodeai-enterprise-<buildId>/
  deploy.env                 # 0600，共享配置/状态（含密码）
  components/<c>/.env        # 0600，生成给 compose；不要手改
  components/<c>/<c>.env     # 0600，可选组件覆盖
  data/                      # 0700
    deployment               # 0600，DEPLOYMENT 标记
    endpoints/               # 0600，meilisearch.env / gitea.env / gitea-runner-registration.env
    gitea/ artifacts/ backup-status/   # runner 数据在独立 VM 的 data/gitea-runner-<代号>/
```

### 2.3 配置
默认：`DEPLOYMENT=default`、`PORT=9630`、`PUBLIC_URL` 自动探测、Gitea 13300/13322、全量本机四件套。

| 需求 | 改哪里 |
|---|---|
| 端口/公网地址 | `deploy.env` 的 `PORT`/`PUBLIC_URL`/`BIND_IP` |
| 多部署 | 复制整个包根，副本 `deploy.env` 改 `DEPLOYMENT`，并在 `components/gitea/gitea.env` 错开 Gitea 端口 |
| Gitea 端口/地址/Actions/SSO | `components/gitea/gitea.env` 的 `GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`GITEA_ROOT_URL`/`GITEA_ACTIONS_ENABLED`/`GITEA_PASSWORD_SIGNIN_ENABLED`/`GITEA_BASIC_AUTH_ENABLED` |
| 发布 PostgreSQL/Meilisearch 端口 | `components/postgres/postgres.env` 的 `POSTGRES_PUBLISH`、`components/meilisearch/meilisearch.env` 的 `MEILISEARCH_PUBLISH`（`[bind:]port`，空=不发布） |
| 外部 PostgreSQL | 只装 Server：`components/server/server.env` 写 `SERVER_DATABASE_URL`，不装 postgres |
| 外部 Meilisearch | 只装 Server：`components/server/server.env` 写 `MEILISEARCH_URL/API_KEY/INDEX`，不装 meili |
| 外部 Gitea DB | `components/gitea/gitea.env` 写 `GITEA_DB_HOST` 等；`deploy.env` 先预写 `GITEA_DB_PASSWORD` |
| 外部依赖的额外网络 | `components/server/server.env` 的 `SERVER_EXTRA_NETWORK`、`components/gitea/gitea.env` 的 `GITEA_DB_NETWORK` |
| 内置 Git 归属组织 | 默认 `beecodeai`，无需配置；需要换组织名时在 `components/server/server.env` 写 `BEECODEAI_SERVER_GITEA_ORG=<组织名>`，重跑 `components/server/install.sh` |
| 自定义镜像 | 对应组件 `<c>.env` 的 `*_IMAGE` |

- `DEPLOYMENT` 只来自包根 `deploy.env`；首次运行写 `data/deployment`。改值后再次运行会报错，必须改回或彻底清理 `data/` 和旧卷。
- 密码都在 `deploy.env`（0600），没有 `data/secrets`；外部 Gitea DB 口令第一次 install 前必须预写。
- `components/<c>/.env` 是生成的，不要手改；改配置后重跑 `deploy.sh`。
- **未知键直接报错**：旧版 `COMPONENTS`/`WITH_GITEA`/`NETWORK`/`SERVER_NETWORK` 和把组件键写进 `deploy.env` 都会被拒绝，错误信息会指出该写到哪个文件。

### 2.3.1 校验

- `DEPLOYMENT`：小写字母/数字/短横线，最长 31。
- `PORT`/`GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`*_PUBLISH`：1–65535；Gitea 两个端口必须不同且不能等于 `PORT`。
- `GITEA_ACTIONS_ENABLED`/`GITEA_PASSWORD_SIGNIN_ENABLED`/`GITEA_BASIC_AUTH_ENABLED`：0/1，默认 0。
- `PUBLIC_URL`/`GITEA_ROOT_URL`/`GITEA_SERVER_PUBLIC_URL`：必须 `http(s)://<host>`。
- 外部 Gitea DB：`GITEA_DB_HOST` 非空才外部，`PORT/NAME/USER` 必填；本机只接受空/`disable` 的 `GITEA_DB_SSL_MODE`，`PORT/NAME/USER/NETWORK` 必须为空。
- 外部 Server DB：`SERVER_DATABASE_URL` 必须是 `postgres(ql)://`。

### 2.4 安装顺序
```text
postgres -> meilisearch -> gitea (endpoint/token + login source) -> server (reads endpoint, OIDC ready)
```

- `ensure_deploy_env` 先生成 `GITEA_OIDC_SECRET`=`OIDC_CLIENT_SECRET`；Gitea 先安装一次，写入真实 `data/endpoints/gitea.env`（URL + service token）和 `beecodeai` 登录源（登录源只是 Gitea DB 的一行，不需要 Server 先存在）；Server 最后读 endpoint 启动，OIDC provider 就绪。
- Server 启动后 deploy.sh 校验 `$PUBLIC_URL/.well-known/openid-configuration`，最多重试 60s；仍不可达直接 fail loud。loopback 跳过（浏览器无法用回环地址完成登录）。
- Git 配置由部署自动写入（Gitea URL、service token、登录源名、OIDC client id/secret），App Git 页只用于查看/覆盖，不需要手工填 token。
- 若 Gitea 安装失败，endpoint 不会写，`data/install-complete` 也不会写，下一次仍按首次安装提示处理。
- 升级时 endpoint 已存在，Gitea 复用/更新 token，Server install 直接读取，不再手工。

### 2.5 日常操作
```bash
cd components/postgres
sudo docker compose ps
sudo docker compose logs -f
sudo docker compose down          # 保留卷；down -v 才删卷

cd ../server
sudo docker compose ps
sudo docker compose down
```

- 每组件独立 Compose project `beecodeai-<deployment>-<component>`，`--remove-orphans` 只影响本组件。
- 移除组件：进组件目录 `sudo docker compose down`；卷/`data/` 手工清理。
- 升级：替换包内容，重跑 `sudo ./deploy.sh`。
- 状态/日志：`sudo docker compose ps` / `sudo docker compose logs`。

### 2.6 手动逐组件 / 外部依赖
```bash
cd <包根>
sudo ./components/postgres/install.sh
sudo ./components/meilisearch/install.sh
sudo ./components/gitea/install.sh
sudo ./components/server/install.sh
```

- 顶层 `deploy.sh` 总是全量本机；外部/子集只走手动组件，顺序同上。
- 外部 PostgreSQL：只装 Server，`server.env` 写 `SERVER_DATABASE_URL`；需要额外网络时写 `SERVER_EXTRA_NETWORK`。
- 外部 Meilisearch：只装 Server，`server.env` 写 `MEILISEARCH_URL/API_KEY/INDEX`（`data/endpoints/meilisearch.env` 不存在时使用）。
- 外部 Gitea DB：只装 Gitea，`gitea.env` 写 `GITEA_DB_HOST`/`PORT`/`NAME`/`USER`/`SSL_MODE`/`NETWORK`；`deploy.env` 预写 `GITEA_DB_PASSWORD`。
- 跨机 Gitea：Gitea 机设 `GITEA_SERVER_PUBLIC_URL` 后 install；把 `data/endpoints/gitea.env` 拷到 Server 包；重跑 `components/server/install.sh`，App Git 页只查看/覆盖。
- Gitea 后装：先 `postgres install`（建 gitea 库）→ `gitea install`；Server 已装则重跑 `components/server/install.sh` 读取新 endpoint，App Git 页只查看/覆盖。

### 2.7 重置与断开
```bash
cd components/postgres
sudo docker compose exec -u postgres postgres psql -U beecodeai -d postgres \
  -c "ALTER ROLE beecodeai LOGIN PASSWORD '<new-password>';"
```

改完同步 `deploy.env` 的 `DB_PASSWORD`，重跑 `sudo ./deploy.sh`；Gitea 的库同理把角色换成 `gitea` 并同步 `GITEA_DB_PASSWORD`。

- 断开 Gitea：删除 `data/endpoints/gitea.env` 与 `data/endpoints/gitea-runner-registration.env`，重跑 `sudo ./deploy.sh`；Server install 清 Gitea 集成键，再到 App Git 页查看/清除数据库行。若已装 Runner，先在 VM 上 `docker compose down` 并删 `.runner`。
- 卸载：各组件目录 `sudo docker compose down`；卷和 `data/` 默认保留。

### 2.8 镜像
| 用途 | 镜像 | 离线文件 |
|---|---|---|
| Server | `beecodeai-server:<buildId>` | `server.docker` |
| PostgreSQL | `postgres:17.11-bookworm` | `images/postgres17.docker` |
| Meilisearch | `getmeili/meilisearch:v1.53.1` | `images/meilisearch.docker` |
| Gitea | `gitea/gitea:1.27.3` | `images/gitea-1.27.3.docker` |
| runner（独立组件，VM） | `gitea/act_runner:0.6.1` | `images/act_runner-0.6.1.docker` |
| job | `node:24-bookworm-slim` | `images/node-24-bookworm-slim.docker` |

默认本地没有镜像就 `docker load` 包内 tar，不联网 pull；自定义 `*_IMAGE` 需自行预加载/registry。

### 2.9 排障
- 端口占用：错误给出 key（`PORT`/`GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`*_PUBLISH`）。
- `PUBLIC_URL` 探测不到：在 `deploy.env` 写 `PUBLIC_URL=http://<可达地址>:9630`，重跑。
- 改 `DEPLOYMENT` 报错：改回原值，或彻底清理 `data/` 和旧卷。
- 未知键/组件键位置错误：按错误里的文件名移动配置。
- Gitea 登录/OIDC 失败：确认 Server 已启动且 `PUBLIC_URL` 从 Gitea 容器可达（`docker exec beecodeai-gitea-<代号> curl -fsS <PUBLIC_URL>/.well-known/openid-configuration`）；确认两个 secret 相同，重跑 `gitea install`。
- 旧命令报 `unknown argument`：没有 `install` 子命令，直接 `sudo ./deploy.sh`。

### 2.10 closed Task 物化清理（Daemon 扫描）

Daemon 周期枚举本机 `tasks/*`，把 taskId 批量交给 Server 的 `daemon/task/cleanupCandidates` 判定；Server 只回答"该任务是否已关闭且超过 TTL"，Daemon 只删除 Server 明确返回的集合，再本地删除整个 `tasks/<taskId>`（含 `workdirs/`）。磁盘由 Daemon 自主回收，孤儿任务根与长期离线 Computer 恢复后都能被清理。

- 清理延迟默认 3 天：`BEECODEAI_SERVER_TASK_TTL=259200`（秒），由 Server 判定。
- `BEECODEAI_SERVER_TASK_TTL=0` 禁用清理：Server 对新 RPC 一律返回空集，不清理任何 closed Task。
- Daemon 每轮重新枚举本机根，天然幂等，失败只重试不推进状态。
- Btrfs Task 工作区内存在嵌套子卷时，Daemon 会在首次顶层删除失败后按最深优先顺序删除内部子卷，再重试顶层删除。
- 相关 Computer 离线不阻塞其它机器；该机恢复后自行扫描回收。
- 配置入口：`BEECODEAI_SERVER_TASK_TTL` 随 Server 环境变量传入；扫描周期是 Daemon 内部常量（5 分钟），不是用户配置面。企业部署的配置方式见 §2.6。

### 2.11 审计日志查询（auditEvents）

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

### 2.12 自动备份组件（宿主，按部署）

宿主自动备份组件（`deploy/enterprise/backup/`）与 Server 分开安装，每个部署一套。Server 容器只读挂载该部署的状态目录：

- 宿主状态目录：`<包根>/data/backup-status`；Server 容器只读挂载到 `/var/lib/beecodeai-backup/status:ro`。
- 备份组件安装：`cd <包根>/backup && sudo ./install.py --deployment <部署>`；一台宿主可装多个部署，互不影响。
- 备份卷：交付装机 U 盘的 ③ 分区（ext4，卷标 `beecodeai-backup`，带哨兵 `.beecodeai-backup-volume`）；组件按 `/dev/disk/by-label/beecodeai-backup` 识别，插盘即可用。插盘后 `sudo ./install.py --init-repos --deployment <部署>` 会自动挂载、校验哨兵、初始化 restic 仓并卸载。
- 备份范围（一个 restic 仓）：Server DB、附件、`deploy.env`、`components/*/*.env`、`data/deployment` 与 Gitea（`data/endpoints/gitea.env` 存在时：git 仓库、Gitea DB dump、`app.ini`/jwt/ssh/admin-password）。`data/endpoints/*` 不备份（含服务令牌/注册令牌）；恢复后重跑 `deploy.sh` 重建。每日 02:00 备份时 Gitea 有短暂停机窗口（停 → dump + 复制 → 起并做健康校验）。没有 endpoint 时 MANIFEST 记 `present=false`，不报错。
- 状态契约（JSONL 事件、字段、错误码、进行中判定、多部署共享 USB 盘的串行规则）见 `backup/README.md §状态目录契约`。
- 排障：查看 `<包根>/data/backup-status/` 下最近一次运行文件；备份组件状态与日志见 `backup/README.md`。

### 2.13 数据目录与安全边界

运行时固定放在包根，**替换/升级离线包时保留这些文件**：

```text
beecodeai-enterprise-<buildId>/
├── deploy.env              # 0600，共享配置/运行态；含 DB 密码 / Meili key / SECRET_KEY / bootstrap code
├── components/<c>/<c>.env  # 0600，可选组件覆盖（端口/镜像/外部依赖）
├── components/<c>/.env     # 0600，生成给 compose；不要手改
├── data/                   # 0700
│   ├── deployment          # 0600，DEPLOYMENT 标记
│   ├── endpoints/          # 0600，meilisearch.env / gitea.env / gitea-runner-registration.env
│   ├── gitea/ artifacts/ backup-status/   # runner 数据在独立 VM
│   └── server-runtime.env  # 0600，Server 运行期 DB URL；可重建，不进备份
└── server-artifacts/<buildId>/
```

- Docker 资源名：compose project `beecodeai-<代号>-<组件>`；共享网络 `beecodeai-<代号>`；附件卷 `beecodeai-<代号>-server-attachments`；PostgreSQL 卷 `beecodeai-<代号>_postgres-data`；Meilisearch 卷 `beecodeai-<代号>_meilisearch-data`；容器 `beecodeai-postgres-<代号>` / `beecodeai-meilisearch-<代号>` / `beecodeai-server-<代号>` / `beecodeai-gitea-<代号>`；Runner 在独立 VM，容器与网络为 `beecodeai-gitea-runner-<代号>`。
- **跨机导入 / 恢复数据库时，附件卷必须一起迁移**：附件字节在附件卷里、不在数据库里，只恢复 DB 会出现「任务里能看到附件、打开却提示不存在」。迁移后核对「`attachments` 行数 ↔ 附件卷文件数」与「`sizeBytes` 合计 ↔ 附件卷总字节」一致。
- 一个包根只放一个部署；多部署复制整个包根，在副本 `deploy.env` 改 `DEPLOYMENT`，并在 `components/gitea/gitea.env` 错开端口；目录名不参与身份判断。
- 安全边界：`/dl` 与根路径 `/install.sh`、`/install.ps1` 是公开只读静态文件，不做鉴权、签名链接、CDN 或防下载；`deploy.env`、`components/*/*.env`、`data/endpoints/*.env` 含数据库 / Meilisearch / Gitea 密钥，权限 0600，不得外传。
- 来源 IP：默认 `BEECODEAI_SERVER_CLIENT_IP_MODE=direct`（只取 TCP 对端，`x-forwarded-for` 客户端可伪造、默认忽略）。若 Server 置于反向代理之后，设 `internal-proxy`（通过 `components/server/server.env` 的 `SERVER_*` 透传），并要求代理**覆盖**而非追加 `X-Forwarded-For`，否则最左值可被客户端伪造；直连部署保持 `direct`。

### 2.14 凭据静态加密与主密钥

- `SECRET_KEY` 写在 `deploy.env`（0600），compose 以 `BEECODEAI_SERVER_SECRET_KEY` 注入 Server；应用（Server）全程只读该键，不写部署文件。
- `credentials.envText`、`credentialFiles.content`、`modelProviders.apiKey`、`serverConfigs.value`、`computers.computerToken`、`computers.enrollmentCode` 静态加密（`enc:aes:` 信封）。Server 启动、开始监听前做**只读 canary**（每张涉及表取一个密文深解，错钥/坏密文即启动失败、容器 unhealthy）；读取侧只接受密文，不做明文兼容。**恢复数据库备份时必须使用与该库对应的 `SECRET_KEY`**。
- 备份里是密文，主密钥不在备份内。**主密钥丢失 = 密文不可恢复**，请与数据库备份分开保管并做副本。
- 无在线轮换：主密钥泄露时停服后对库做一次离线重加密（旧钥解密、新钥重写）再起服；已导出的旧备份仍可被旧钥解开，换钥不等于止血。
- daemon materialize 会把明文凭据经 Server→Daemon 通道下发；生产必须使用 TLS 反代或 Tailscale/WireGuard，禁止裸 `http://` 局域网明文通道承载凭据。

### 2.15 交付预置：DeepSeek Harness + DeepSeek + 智能体

产品**没有自动默认引擎**：新建智能体时引擎初始为空，必须按该电脑已装引擎手选。因此对外说的「默认 DeepSeek Harness + 官方 DeepSeek」由**交付预置**保证。首装 Server、装好 daemon 后：

1. 在「电脑」页给目标电脑安装 **DeepSeek Harness** 引擎。Linux / macOS 装在 daemon 用户的 `~/.local/bin`，需要能访问镜像源；Windows 装官方桌面版到 `%LOCALAPPDATA%\Programs\DeepSeek Harness`，从 download.deepseek.com 下载官方安装器，不需要 Node。详见 §3.7。
2. 在「模型」页新建供应商 **官方 DeepSeek**：填客户自备的 API Key；Anthropic 兼容地址填 `https://api.deepseek.com/anthropic`，OpenAI 兼容地址填 `https://api.deepseek.com/v1`；保存后**跑一次真实调用**确认可用。
3. 在「智能体」页新建一个使用 **DeepSeek Harness + DeepSeek 模型**的智能体（例如「程序员」）。

> 这是交付预置动作，不是产品自动默认。完全离线（装不上引擎、连不上模型 API）时，需先解决网络或预装引擎。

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
    %LOCALAPPDATA%\BeeCodeAI-Desktop-<代号>\current\daemon\beecodeai.exe  # daemon seed（首装复制来源，也是包内版本）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\beecodeai.exe                         # daemon 二进制（Host 启动自愈 / hostSync 替换）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\deployment                            # 部署代号标记（无 BOM/换行）
    %LOCALAPPDATA%\BeeCodeAI-<代号>\logs\daemon.log                       # daemon 日志
    %LOCALAPPDATA%\BeeCodeAI-<代号>\logs\host.log                         # Host 日志：包内对齐决定/结果、hostSync 下发、任务修复
    %LOCALAPPDATA%\BeeCodeAI-<代号>\logs\install-hook.log                 # 安装/更新 hook 日志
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
- **装/更新桌面 APP 的本地对齐**：Host 每次启动先用包内 `current\daemon\beecodeai.exe` 对齐稳定目录 daemon（buildId 不同就换，升级/降级都覆盖；替换前 `.bak`、替换后 5s/20s 健康门，失败回滚旧 daemon），然后才处理 Server 下发的升级。安装/更新 hook 会把计划任务指回当前 Host 并停掉旧实例，**但不在安装期间启动 Host**（安装器退出会杀掉应用进程，与 `--no-start` 一致）；Host 在打开 APP 或下一次登录时启动，启动时完成对齐。过程见 `logs\host.log`。

### 3.7 编程引擎（Runtime）安装 / 升级的网络前提

daemon 按用户在 APP「电脑」页触发的安装/升级，把编程引擎装到 daemon 用户的 ~/.local/bin（Windows 为 %USERPROFILE%\.local），不随企业离线包分发。例外是 Windows 上的 DeepSeek Harness：装官方桌面版到 %LOCALAPPDATA%\Programs\DeepSeek Harness，自带 dsh 运行时、不需要 Node。daemon 主机需要能访问：

| 引擎 | 来源 | 说明 |
|---|---|---|
| claude / codex / opencode / codebuddy / pi / deepseekharness（Linux / macOS）/ ccusage | https://registry.npmmirror.com | npm 包，安装命令内写死 --registry |
| deepseekharness（Windows） | https://download.deepseek.com | 官方桌面版安装器（dsh-latest-windows-x64.exe），不需要 Node |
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
- **Windows 包内对齐**：每次 Host 启动在 `logs\host.log` 记 `package-refresh ... decision=refresh|aligned|unreadable` 与 `install result=ok|rollback origin=package`。对齐后健康门失败会回滚原 daemon、服务保持可用；若计划任务仍指向旧布局 `BeeCodeAI-<代号>\beecodeai-desktop.exe`，装一次含本修复的新包（install/update hook 会重注册任务），或由管理员执行 `daemon install --host-executable <current host>` 修复。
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

适用场景：客户没有内网 Git，或需要交钥匙。默认一键全量包含 Gitea；客户已有 GitLab / Gitee 私有化 / 其他 Git 时，只手动安装 Server 栈，不装 Gitea。Gitea 与 PostgreSQL / Meilisearch / Server 是同一套部署里的独立组件：共用 `deploy.env`、网络和卷，但可单独安装、升级、卸载。

### 6.1 前提

- 本机 PostgreSQL：`components/postgres/install.sh` 会建/验 `beecodeai`、`gitea` 两个库，并生成 `GITEA_DB_PASSWORD`。
- 外部 PostgreSQL：`components/gitea/gitea.env` 写 `GITEA_DB_HOST`/`PORT`/`NAME`/`USER`/`SSL_MODE`/`NETWORK`；`deploy.env` 必须先预写 `GITEA_DB_PASSWORD`。库/角色由客户 DBA 预创建，安装器只验证连接，不建库。
- HTTP / SSH 端口在 `components/gitea/gitea.env` 配置（默认 13300 / 13322，不能相同，也不能等于 Server 的 `PORT`）。
- Gitea 只做 Git；Actions 默认关。CI Runner 是独立组件，装在专用 VM（见 6.8），不在本机挂 docker.sock。

### 6.2 一键全量（单条命令）

    sudo ./deploy.sh

同一条命令内部：Gitea 先安装一次，写入真实 endpoint/token 和 `beecodeai` OIDC 登录源；Server 最后读 endpoint 启动，OIDC provider 就绪；deploy.sh 最后校验 discovery（最多 60s），不可达直接失败。

Git 配置由部署自动写入，App Git 页只查看/覆盖；这与 OIDC 登录源是两件事，不影响 Gitea 登录按钮。

Gitea root URL 默认 `http://<PUBLIC_HOST>:13300`；需要域名/TLS 时在 `components/gitea/gitea.env` 写 `GITEA_ROOT_URL=https://git.example.com`（证书链要能被 Gitea 容器信任）。

SSO 默认：`DISABLE_REGISTRATION=true`、`ACCOUNT_LINKING=login`、`USERNAME=preferred_username`、`GITEA_PASSWORD_SIGNIN_ENABLED=0`、`GITEA_BASIC_AUTH_ENABLED=0`。首次安装安装器自动开一次性密码窗口（日志 `password window=1 reason=first-install`），按 6.4 绑定 admin 后显式设 0；升级时若有本地用户、未绑 SSO 的 admin、或没有 admin（`reason=local-users` / `admin-not-linked` / `admin-missing`），会自动开窗口，不会锁死。

### 6.3 单独安装 / 跨机

    sudo ./components/postgres/install.sh
    sudo ./components/gitea/install.sh
    # Server 侧（本机或跨机）
    sudo ./components/server/install.sh

- 跨机 Gitea：Gitea 机设 `GITEA_SERVER_PUBLIC_URL=http://<server-host>:9630` 后 install；把 Gitea 机 `data/endpoints/gitea.env` 拷到 Server 包同路径；重跑 `components/server/install.sh`，App Git 页只查看/覆盖。
- 外部 Gitea DB：只装 Gitea，按 6.1 配 `gitea.env` 与 `deploy.env` 口令；`GITEA_DB_HOST` 为空才是本机 PG。
- 每组件装完可直接 `cd components/<c> && sudo docker compose ps|logs|down`；`down` 保留卷，`down -v` 才删卷。

### 6.4 使用

1. **首次安装**：先在 App 完成 Server 管理员初始化；浏览器打开 `GITEA_ROOT_URL`，用 `admin` 和 `<包根>/data/gitea/admin-password`（0600）登录；登录状态下打开 `/user/oauth2/beecodeai` 绑定 SSO。之后在 `components/gitea/gitea.env` 设 `GITEA_PASSWORD_SIGNIN_ENABLED=0` 并重跑 `sudo ./deploy.sh`，密码登录关闭。
2. 日常用 SSO 登录；新用户按 `preferred_username` 自动建号，本地注册关闭。旧用户升级时按安装器日志的窗口提示绑定一次。
3. 建仓库；HTTPS 推送用 Web 生成的 access token，SSH 推送先上传公钥。
4. CI：`GITEA_ACTIONS_ENABLED=1` 后重跑 `components/gitea/install.sh`；Server install 生成 `data/endpoints/gitea-runner-registration.env`；按 6.8 在 VM 安装 Runner；仓库放 `.gitea/workflows/ci.yml`，push 触发。

### 6.5 运行期网络前提

| 环节 | 需要公网 | 说明 |
|---|---|---|
| 安装（镜像、PostgreSQL 连接） | 否 | 镜像随离线包；PG 连接需预先可用 |
| job 镜像 | 否 | 随包预置 |
| actions/checkout 等 action | 默认是 | 受限出口改 `[actions] DEFAULT_ACTIONS_URL` |
| 模型 API | 是 | 私有化不等于完全离线 |

### 6.6 运维边界

- 备份组件按 `data/endpoints/gitea.env` 判断是否备份 Gitea；Gitea 使用外部 PostgreSQL 时其数据库由客户 DBA 备份。PostgreSQL 的备份/HA 归 PG 组件。`data/endpoints/*` 不进备份，恢复后重跑 `deploy.sh` 重建。
- 断开 Gitea：删除 `data/endpoints/gitea.env` 与 `data/endpoints/gitea-runner-registration.env`，重跑 `sudo ./deploy.sh`；Server install 清 Gitea 集成键，再到 App「Git 配置」页清数据库行。已装 Runner 时先在 VM 上 `docker compose down` 并删 `.runner`。
- 卸载：`cd components/gitea && sudo docker compose down`；`<包根>/data/gitea` 与卷默认保留，按需手工清理。
- Runner 只挂 VM 自己的 docker.sock；job 的 root 是 VM root。不要把 Server 放在同一 VM，也不要把 docker.sock 挂到 Server 主机。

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
### 6.8 Gitea Runner（独立组件，VM）

Runner 不在 Server 主机上。它在专用 VM 里跑 act_runner，job 容器是它的兄弟容器，用 VM 自己的 docker.sock；VM 只放行到 Gitea，不放 Server / PostgreSQL / Meilisearch 凭据。job 的 root 是 VM root，所以 VM 必须是可丢弃的。

前提：

- 专用 VM（systemd-detect-virt --vm 通过；非 VM 拒绝安装，测试可设 GITEA_RUNNER_ALLOW_NON_VM=1），Docker Engine + Compose v2。
- VM 能访问 GITEA_INSTANCE_URL；不能访问 Server / PostgreSQL / Meilisearch。
- Gitea 侧 GITEA_ACTIONS_ENABLED=1，Server install 已生成 data/endpoints/gitea-runner-registration.env。

开启与安装：

1. components/gitea/gitea.env 设 GITEA_ACTIONS_ENABLED=1，重跑 sudo ./components/gitea/install.sh（或 sudo ./deploy.sh）。
2. 重跑 sudo ./components/server/install.sh：启动 Server 前用一次性容器确保 org、生成 org 级注册令牌，写 0600 的 data/endpoints/gitea-runner-registration.env（首行是生成标记）。
3. 把该文件放到 VM 包根的 data/endpoints/；把 components/gitea-runner/ 与 images/act_runner-0.6.1.docker、images/node-24-bookworm-slim.docker 带到 VM。
4. VM 上 sudo ./components/gitea-runner/install.sh。读取顺序：gitea-runner.env > 端点文件 > 默认值；照抄 example 只填 token 时 URL / 部署名来自端点文件。
5. 验证：docker ps 有 beecodeai-gitea-runner-<代号>；Gitea 组织 Settings → Actions → Runners 显示 online；跑一个不含 uses: 的 workflow。

关闭：

- components/gitea/gitea.env 设 GITEA_ACTIONS_ENABLED=0，重跑 gitea / server install。Server install 只删除首行带生成标记的注册文件；手工文件保留并警告。
- VM 上 docker compose --env-file data/gitea-runner-<代号>/.env -f components/gitea-runner/compose.yaml down；删 data/gitea-runner-<代号>；组织设置删离线 Runner 记录。

升级 / 换令牌：

- 升级：替换组件目录和两个镜像，重跑 install；已有 .runner 复用。
- 换令牌：先 down，删 data/gitea-runner-<代号>/.runner，再重跑 install。

离线：

- 默认 job 镜像 node:24-bookworm-slim。actions/checkout 走 Gitea REST 归档，不需要 git；submodules / LFS / 稀疏 checkout 需要 git，自带含 git 的 job 镜像并设 GITEA_RUNNER_JOB_IMAGE。
- action 代码默认从 github.com clone；VM 不通外网时，不含 uses: 的 workflow 可跑，含 uses: 明确失败。离线 action 源不在默认范围。

安全：

- Runner VM 不存 Server 凭据；注册令牌本身不能读仓库，runner 跑 job 时按 Gitea 授权读仓库。
- 不要把 Runner 装回 Server 主机；非 VM 的 override 只用于测试。

