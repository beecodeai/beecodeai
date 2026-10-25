# 企业版部署 Runbook（v31）

## 1. 一句话

```bash
cd /opt/beecodeai/beecodeai-enterprise-<buildId>
sudo ./deploy.sh
```

- 默认零配置：不预建 `deploy.env`、不建组件 env、不复制 `deploy.env.example`。
- `deploy.sh` 不接受任何参数/子命令；传参报错。
- 重复执行 = 升级/收敛。
- 组件脚本也无参：`sudo ./components/postgres/install.sh`。

## 2. 目录

源码仓：`deploy/enterprise/` 下有 `deploy.sh`、`deploy.env.example`、`components/{lib,postgres,meilisearch,server,gitea}`。

离线包根：`deploy.sh`、`deploy.env.example`、`docker-install`、`cleanup-server-images.sh`、`RUNBOOK.md`、`SHA256SUMS`、`components/`、`images/*.docker`、`server.docker`、`server-artifacts/<buildId>/`、`backup/`。

运行时：

```text
beecodeai-enterprise-<buildId>/
  deploy.env                 # 0600，共享配置/状态（含密码）
  components/<c>/.env        # 0600，生成给 compose；不要手改
  components/<c>/<c>.env     # 0600，可选用户覆盖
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
| 多部署 | 复制整个包根，副本 `deploy.env` 改 `DEPLOYMENT`，并错开 Gitea 端口 |
| 外部 PostgreSQL | 只装 Server：`components/server/server.env` 写 `SERVER_DATABASE_URL`，不装 postgres |
| 外部 Meilisearch | 只装 Server：`components/server/server.env` 写 `MEILISEARCH_*`，不装 meili |
| 外部 Gitea DB | `components/gitea/gitea.env` 写 `GITEA_DB_HOST` 等；`deploy.env` 先预写 `GITEA_DB_PASSWORD` |
| 自定义镜像 | 对应组件 `<c>.env` 的 `*_IMAGE` |

- `DEPLOYMENT` 只来自包根 `deploy.env`；首次运行写 `data/deployment`。改值后再次运行会报错，必须改回或彻底清理 `data/` 和旧卷。
- 密码都在 `deploy.env`（0600），没有 `data/secrets`；外部 Gitea DB 口令第一次 install 前必须预写。
- `components/<c>/.env` 是生成的，不要手改；改配置后重跑 `deploy.sh`。

## 4. 安装顺序

```text
postgres -> meilisearch -> server -> gitea
```

- Server 先起，不依赖 Gitea；`ensure_deploy_env` 在 Server 前生成 `GITEA_OIDC_SECRET`=`OIDC_CLIENT_SECRET`。
- Gitea 最后看到 Server healthy，配置 OIDC source，写 `data/endpoints/gitea.env`。
- **首次 App Git 配置手工一次**：打开 Server App Git 页，用 endpoint 配置 Gitea。
- 升级时 endpoint 已存在，Server install 自动写入，不再手工。

## 5. 日常操作

```bash
cd components/postgres
docker compose ps
docker compose logs -f
docker compose down          # 保留卷；down -v 才删卷

cd ../server
docker compose ps
docker compose down
```

- 每组件独立 Compose project `beecodeai-<deployment>-<component>`，`--remove-orphans` 只影响本组件。
- 移除组件：进组件目录 `docker compose down`；卷/`data/` 手工清理。
- 升级：替换包内容，重跑 `sudo ./deploy.sh`。
- 状态/日志：`docker compose ps` / `docker compose logs`。

## 6. 手动逐组件 / 外部依赖

```bash
cd <包根>
sudo ./components/postgres/install.sh
sudo ./components/meilisearch/install.sh
sudo ./components/server/install.sh
sudo ./components/gitea/install.sh
```

- 顶层 `deploy.sh` 总是全量本机；外部/子集只走手动组件。
- 外部 PostgreSQL：只装 Server，`server.env` 写 `SERVER_DATABASE_URL`。
- 外部 Meilisearch：只装 Server，`server.env` 写 `MEILISEARCH_URL/API_KEY/INDEX`。
- 外部 Gitea DB：只装 Gitea，`gitea.env` 写 `GITEA_DB_HOST`/`PORT`/`NAME`/`USER`/`SSL_MODE`；`deploy.env` 预写 `GITEA_DB_PASSWORD`。
- 跨机 Gitea：Gitea 机设 `GITEA_SERVER_PUBLIC_URL` 后 install；把 `data/endpoints/gitea.env` 拷到 Server 包；首次 App Git 页手工配置。
- Gitea 后装：先 `postgres install`（建 gitea 库）→ `gitea install`；Server 已装则在 App Git 页配置 endpoint。

## 7. 重置与断开

```bash
cd components/postgres
docker compose exec -u postgres postgres psql -U beecodeai -d postgres \
  -c "ALTER ROLE beecodeai LOGIN PASSWORD '<new-password>';"
```

改完同步 `deploy.env` 的 `DB_PASSWORD`，重跑 `sudo ./deploy.sh`。

- 断开 Gitea：删除 `data/endpoints/gitea.env`，重跑 `sudo ./deploy.sh`；Server install 清 Gitea 集成键，再到 App Git 页清配置行。
- 卸载：各组件目录 `docker compose down`；卷和 `data/` 默认保留。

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

- 端口占用：错误给出 key（`PORT`/`GITEA_HTTP_PORT`/`GITEA_SSH_PORT`）。
- `PUBLIC_URL` 探测不到：在 `deploy.env` 写 `PUBLIC_URL=http://<可达地址>:9630`，重跑。
- 改 `DEPLOYMENT` 报错：改回原值，或彻底清理 `data/` 和旧卷。
- Gitea 登录/OIDC 失败：确认 Server 先起、Gitea 最后装；确认两个 secret 相同，重跑 `gitea install`。
- 旧命令报 `unknown argument`：没有 `install` 子命令，直接 `sudo ./deploy.sh`。
