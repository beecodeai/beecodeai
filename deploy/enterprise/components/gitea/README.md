# Gitea 组件（内网 Git + Actions Runner）

Gitea 是包内独立组件；`./deploy.sh` 内部顺序是 **postgres → meilisearch → gitea（写 endpoint/token + 登录源）→ server（读 endpoint 启动）**，同一条命令完成；Gitea 只安装一次。

## 安装

```bash
# 一键全量（默认包含 Gitea）
sudo ./deploy.sh

# 单独安装（需要先有 PostgreSQL 库/角色）
sudo ./components/postgres/install.sh
sudo ./components/gitea/install.sh
```

- 本机 PostgreSQL：postgres install 会建/验 `beecodeai`、`gitea` 两个库，并生成 `GITEA_DB_PASSWORD`。
- 外部 Gitea DB：`components/gitea/gitea.env` 写非空 `GITEA_DB_HOST` + `PORT/NAME/USER`；`deploy.env` 必须先预写 `GITEA_DB_PASSWORD`，否则 install 直接报错。
- 外部 PG 的 database/role 由客户 DBA 预创建；安装器只验证连接，不建库。
- 已有 SQLite 数据不再自动识别；本组件只支持 PostgreSQL，请先自行迁移或清理。

## 默认值

- 数据目录：`<包根>/data/gitea`
- HTTP / SSH：13300 / 13322，可在 `components/gitea/gitea.env` 覆盖
- 管理员：`admin`，密码随机生成并写入 `<包根>/data/gitea/admin-password`（0600）
- Runner：默认安装 `act_runner`，job 镜像 `node:24-bookworm-slim`；`GITEA_RUNNER_ENABLED=0` 关闭
- 数据库：PostgreSQL，database/role 默认 `gitea`

## OIDC

- Gitea 先安装，写入真实 endpoint/token 和 `beecodeai` 登录源；登录源只是 Gitea DB 的一行，Gitea 只在用户点登录时才拉 Server discovery，所以不需要 Server 提前存在。Server 随后读 endpoint 启动，OIDC provider 就绪；deploy.sh 最后校验 discovery（最多 60s），不可达直接失败。loopback 跳过。
- OIDC secret 由 `ensure_deploy_env` 在 Server 之前生成：`GITEA_OIDC_SECRET`=`OIDC_CLIENT_SECRET`；Gitea install 不重新生成。
- 跨机：Gitea 机设 `GITEA_SERVER_PUBLIC_URL=http://<server-host>:9630` 后重跑 install；endpoint 拷到 Server 包，重跑 `components/server/install.sh`，App Git 页只查看/覆盖。
- 解绑：删 `data/endpoints/gitea.env`，重跑 `sudo ./deploy.sh`（Server install 清 Gitea 集成键），再到 App Git 页查看/清除数据库行。

## 运维

```bash
cd components/gitea
sudo docker compose ps
sudo docker compose logs -f
sudo docker compose down          # 保留 data/ 和卷
```

- 升级：替换包内容，重跑 `sudo ./deploy.sh`（或单独重跑 `components/gitea/install.sh`）。
- 移除：`sudo docker compose down`；`data/gitea` 按需手工删。
- 重置管理员：用 Gitea 容器内 `gitea admin user change-password`，或删除 `data/gitea` 重建（会丢数据，确认后操作）。

## 使用

1. 浏览器打开 `GITEA_ROOT_URL`（默认 `http://<PUBLIC_HOST>:13300`），用 `admin` 和 `data/gitea/admin-password` 登录。
2. 建仓库；HTTPS 推送用 Web 生成的 access token，SSH 推送先上传公钥。
3. CI：仓库里放 `.gitea/workflows/ci.yml`，push 触发；Runner 已注册。
