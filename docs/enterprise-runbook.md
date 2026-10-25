# 企业版部署 Runbook（v31）

## 1. 一句话

```bash
cd /opt/beecodeai/beecodeai-enterprise-<buildId>
sudo ./deploy.sh
```

- 默认零配置：不预建 `deploy.env`、不建组件 env、不复制 `deploy.env.example`。
- `deploy.sh` 不接受任何参数/子命令；传参报错。
- 重复执行 = 升级/收敛；顺序固定 `postgres → meilisearch → server → gitea`。
- 组件脚本也无参：`sudo ./components/postgres/install.sh`。

## 2. 目录

源码仓：`deploy/enterprise/` 下有 `deploy.sh`、`deploy.env.example`、`components/{lib,postgres,meilisearch,server,gitea}`。

离线包根：`deploy.sh`、`deploy.env.example`、`docker-install`、`cleanup-server-images.sh`、`RUNBOOK.md`、`SHA256SUMS`、`components/`、`images/*.docker`、`server.docker`、`server-artifacts/<buildId>/`、`backup/`。

运行时：

```text
beecodeai-enterprise-<buildId>/
  deploy.env                 # 0600，共享配置/状态（含密码）
  components/<c>/.env        # 0600，生成给 compose；不要手改
  components/<c>/<c>.env     # 0600，可选组件覆盖
  data/                      # 0700
    deployment               # 0600，DEPLOYMENT 标记
    endpoints/               # 0600，meilisearch.env / gitea.env
    gitea/ runner/ artifacts/ backup-status/
```

## 3. 配置

默认：`DEPLOYMENT=default`、`PORT=9630`、`PUBLIC_URL` 自动探测、Gitea 13300/13322、全量本机四件套。

| 需求 | 改哪里 |
|---|---|
| 端口/公网地址 | `deploy.env` 的 `PORT`/`PUBLIC_URL`/`BIND_IP` |
| 多部署 | 复制整个包根，副本 `deploy.env` 改 `DEPLOYMENT`，并在 `components/gitea/gitea.env` 错开 Gitea 端口 |
| Gitea 端口/地址/runner | `components/gitea/gitea.env` 的 `GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`GITEA_ROOT_URL`/`GITEA_RUNNER_ENABLED` |
| 发布 PostgreSQL/Meilisearch 端口 | `components/postgres/postgres.env` 的 `POSTGRES_PUBLISH`、`components/meilisearch/meilisearch.env` 的 `MEILISEARCH_PUBLISH`（`[bind:]port`，空=不发布） |
| 外部 PostgreSQL | 只装 Server：`components/server/server.env` 写 `SERVER_DATABASE_URL`，不装 postgres |
| 外部 Meilisearch | 只装 Server：`components/server/server.env` 写 `MEILISEARCH_URL/API_KEY/INDEX`，不装 meili |
| 外部 Gitea DB | `components/gitea/gitea.env` 写 `GITEA_DB_HOST` 等；`deploy.env` 先预写 `GITEA_DB_PASSWORD` |
| 外部依赖的额外网络 | `components/server/server.env` 的 `SERVER_EXTRA_NETWORK`、`components/gitea/gitea.env` 的 `GITEA_DB_NETWORK` |
| 自定义镜像 | 对应组件 `<c>.env` 的 `*_IMAGE` |

- `DEPLOYMENT` 只来自包根 `deploy.env`；首次运行写 `data/deployment`。改值后再次运行会报错，必须改回或彻底清理 `data/` 和旧卷。
- 密码都在 `deploy.env`（0600），没有 `data/secrets`；外部 Gitea DB 口令第一次 install 前必须预写。
- `components/<c>/.env` 是生成的，不要手改；改配置后重跑 `deploy.sh`。
- **未知键直接报错**：旧版 `COMPONENTS`/`WITH_GITEA`/`NETWORK`/`SERVER_NETWORK` 和把组件键写进 `deploy.env` 都会被拒绝，错误信息会指出该写到哪个文件。

### 3.1 校验

- `DEPLOYMENT`：小写字母/数字/短横线，最长 31。
- `PORT`/`GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`*_PUBLISH`：1–65535；Gitea 两个端口必须不同且不能等于 `PORT`。
- `PUBLIC_URL`/`GITEA_ROOT_URL`/`GITEA_SERVER_PUBLIC_URL`：必须 `http(s)://<host>`。
- 外部 Gitea DB：`GITEA_DB_HOST` 非空才外部，`PORT/NAME/USER` 必填；本机只接受空/`disable` 的 `GITEA_DB_SSL_MODE`，`PORT/NAME/USER/NETWORK` 必须为空。
- 外部 Server DB：`SERVER_DATABASE_URL` 必须是 `postgres(ql)://`。

## 4. 安装顺序

```text
postgres -> meilisearch -> server -> gitea
```

- Server 先起，不依赖 Gitea；`ensure_deploy_env` 在 Server 前生成 `GITEA_OIDC_SECRET`=`OIDC_CLIENT_SECRET`。
- Gitea 最后配置 OIDC：只有 Server 容器 healthy（或显式 `GITEA_SERVER_PUBLIC_URL`）**且** discovery 从 Gitea 容器可达时才创建/跳过登录源；loopback 或 discovery 不通会跳过并打印 warning，不阻塞安装。
- **首次 App Git 配置手工一次**：打开 Server App Git 页，用 `data/endpoints/gitea.env` 配置 Gitea。安装结束时只在第一次安装提示，重跑不再提示。
- 升级时 endpoint 已存在，Server install 自动写入，不再手工。

## 5. 日常操作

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

## 6. 手动逐组件 / 外部依赖

```bash
cd <包根>
sudo ./components/postgres/install.sh
sudo ./components/meilisearch/install.sh
sudo ./components/server/install.sh
sudo ./components/gitea/install.sh
```

- 顶层 `deploy.sh` 总是全量本机；外部/子集只走手动组件，顺序同上。
- 外部 PostgreSQL：只装 Server，`server.env` 写 `SERVER_DATABASE_URL`；需要额外网络时写 `SERVER_EXTRA_NETWORK`。
- 外部 Meilisearch：只装 Server，`server.env` 写 `MEILISEARCH_URL/API_KEY/INDEX`（`data/endpoints/meilisearch.env` 不存在时使用）。
- 外部 Gitea DB：只装 Gitea，`gitea.env` 写 `GITEA_DB_HOST`/`PORT`/`NAME`/`USER`/`SSL_MODE`/`NETWORK`；`deploy.env` 预写 `GITEA_DB_PASSWORD`。
- 跨机 Gitea：Gitea 机设 `GITEA_SERVER_PUBLIC_URL` 后 install；把 `data/endpoints/gitea.env` 拷到 Server 包；首次 App Git 页手工配置。
- Gitea 后装：先 `postgres install`（建 gitea 库）→ `gitea install`；Server 已装则在 App Git 页配置 endpoint。

## 7. 重置与断开

```bash
cd components/postgres
sudo docker compose exec -u postgres postgres psql -U beecodeai -d postgres \
  -c "ALTER ROLE beecodeai LOGIN PASSWORD '<new-password>';"
```

改完同步 `deploy.env` 的 `DB_PASSWORD`，重跑 `sudo ./deploy.sh`；Gitea 的库同理把角色换成 `gitea` 并同步 `GITEA_DB_PASSWORD`。

- 断开 Gitea：删除 `data/endpoints/gitea.env`，重跑 `sudo ./deploy.sh`；Server install 清 Gitea 集成键，再到 App Git 页清配置行。
- 卸载：各组件目录 `sudo docker compose down`；卷和 `data/` 默认保留。

## 8. 备份

- 备份组件是包内 `backup/`，不是 `deploy.sh` 的动作。
- 必含：`deploy.env`、`components/*/*.env`、`data/endpoints/*`、`data/gitea/`、`data/runner/`、`data/deployment`。
- 不再读 `WITH_GITEA`/`COMPONENTS`：按 Gitea 容器、endpoint、本机 PG 判断。
- 安装/恢复见 `backup/README.md`。

## 9. 镜像

| 用途 | 镜像 | 离线文件 |
|---|---|---|
| Server | `beecodeai-server:<buildId>` | `server.docker` |
| PostgreSQL | `postgres:17.11-bookworm` | `images/postgres17.docker` |
| Meilisearch | `getmeili/meilisearch:v1.53.1` | `images/meilisearch.docker` |
| Gitea | `gitea/gitea:1.27.3` | `images/gitea-1.27.3.docker` |
| runner | `gitea/act_runner:0.6.1` | `images/act_runner-0.6.1.docker` |
| job | `node:24-bookworm-slim` | `images/node-24-bookworm-slim.docker` |

默认本地没有镜像就 `docker load` 包内 tar，不联网 pull；自定义 `*_IMAGE` 需自行预加载/registry。

## 10. 排障

- 端口占用：错误给出 key（`PORT`/`GITEA_HTTP_PORT`/`GITEA_SSH_PORT`/`*_PUBLISH`）。
- `PUBLIC_URL` 探测不到：在 `deploy.env` 写 `PUBLIC_URL=http://<可达地址>:9630`，重跑。
- 改 `DEPLOYMENT` 报错：改回原值，或彻底清理 `data/` 和旧卷。
- 未知键/组件键位置错误：按错误里的文件名移动配置。
- Gitea 登录/OIDC 失败：确认 Server 先起且 `PUBLIC_URL` 从 Gitea 容器可达（`docker exec beecodeai-gitea-<代号> curl -fsS <PUBLIC_URL>/.well-known/openid-configuration`）；确认两个 secret 相同，重跑 `gitea install`。
- 旧命令报 `unknown argument`：没有 `install` 子命令，直接 `sudo ./deploy.sh`。
