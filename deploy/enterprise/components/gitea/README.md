# Gitea 组件（Git）

Gitea 是包内独立组件，只做 Git。`./deploy.sh` 顺序是 **postgres → meilisearch → gitea（写 endpoint/token + 登录源）→ server（读 endpoint 启动）**；Gitea 只安装一次。CI Runner 是另一个组件（`components/gitea-runner`），装在独立 VM，默认不装。

## 安装

```bash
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
- Actions（CI）：`GITEA_ACTIONS_ENABLED=0`（默认关）；开启后仍需在 VM 上安装 `components/gitea-runner`
- 本地注册：`DISABLE_REGISTRATION=true`；密码登录：`GITEA_PASSWORD_SIGNIN_ENABLED=0`；Git/API basic auth：`GITEA_BASIC_AUTH_ENABLED=0`（token 仍可用）
- 数据库：PostgreSQL，database/role 默认 `gitea`

## SSO 与首次管理员

Gitea 启动参数：`ENABLE_AUTO_REGISTRATION=true`、`USERNAME=preferred_username`、`ACCOUNT_LINKING=login`。

- **首次安装**：安装器检测到空库，自动开一次性密码窗口（日志 `password window=1 reason=first-install`）。先在 App 完成 Server 管理员初始化，然后用 `data/gitea/admin-password` 登录 Gitea，登录状态下打开 `/user/oauth2/beecodeai` 绑定 SSO；之后在 `gitea.env` 设 `GITEA_PASSWORD_SIGNIN_ENABLED=0` 并重跑 install（日志 `window=0 reason=explicit`）。
- **升级**：有本地非 admin 用户、本地 admin 未绑 SSO、或 admin 缺失时，安装器自动开窗口（`reason=local-users` / `admin-not-linked` / `admin-missing`），不会把旧用户锁在门外；全部绑定后显式设 0。
- 窗口只恢复 Web 密码表单；`GITEA_BASIC_AUTH_ENABLED=0` 时旧用户原来的 Git HTTPS 密码推送仍不可用，绑定后用 access token。
- loopback 部署（`PUBLIC_URL` 是 127.0.0.1）跳过登录源：Gitea 容器访问不到宿主回环；要 SSO 必须把 `PUBLIC_URL` 或 `GITEA_SERVER_PUBLIC_URL` 设成容器可达地址。

## OIDC

- Gitea 先安装，写入真实 endpoint/token 和 `beecodeai` 登录源；登录源只是 Gitea DB 的一行，Gitea 只在用户点登录时才拉 Server discovery，所以不需要 Server 提前存在。Server 随后读 endpoint 启动，OIDC provider 就绪；deploy.sh 最后校验 discovery（最多 60s），不可达直接失败。loopback 跳过。
- OIDC secret 由 `ensure_deploy_env` 在 Server 之前生成：`GITEA_OIDC_SECRET`=`OIDC_CLIENT_SECRET`；Gitea install 不重新生成。
- 跨机：Gitea 机设 `GITEA_SERVER_PUBLIC_URL=http://<server-host>:9630` 后重跑 install；endpoint 拷到 Server 包，重跑 `components/server/install.sh`。
- 解绑：删 `data/endpoints/gitea.env`，重跑 `sudo ./deploy.sh`（Server install 清 Gitea 集成键）。

## Actions 与 Runner

1. `components/gitea/gitea.env` 设 `GITEA_ACTIONS_ENABLED=1`，重跑 `components/gitea/install.sh`（或 deploy.sh）。
2. `components/server/install.sh` 在启动 Server 前用一次性容器确保 org、生成 org 级注册令牌，写 `data/endpoints/gitea-runner-registration.env`（0600，含生成标记）。
3. 把该端点文件带到独立 VM，安装 `components/gitea-runner`（见其 README）。
4. `GITEA_ACTIONS_ENABLED=0` 时安装器只删除带生成标记的注册文件，手工创建的文件保留并警告。

## 运维

```bash
cd components/gitea
sudo docker compose ps
sudo docker compose logs -f
sudo docker compose down          # 保留 data/ 和卷
```

- 升级：替换包内容，重跑 `sudo ./deploy.sh`（或单独重跑 `components/gitea/install.sh`）。旧内置 runner 容器由 `up -d --remove-orphans` 删除；安装器还会删除旧 runner 记录、停用实例级注册令牌。
- 移除：`sudo docker compose down`；`data/gitea` 按需手工删。
- 重置管理员：用 Gitea 容器内 `gitea admin user change-password`，或删除 `data/gitea` 重建（会丢数据，确认后操作）。
- 服务令牌：安装器优先复用已有效的 `GITEA_SERVICE_TOKEN`，否则用 `gitea admin user generate-access-token` 生成（不依赖管理员密码 basic auth）。

## 使用

1. 浏览器打开 `GITEA_ROOT_URL`（默认 `http://<PUBLIC_HOST>:13300`），用 SSO 登录（首次安装按上面的 admin 引导）。
2. 建仓库；HTTPS 推送用 Web 生成的 access token，SSH 推送先上传公钥。
3. CI：开启 Actions、装好 Runner 后，仓库放 `.gitea/workflows/ci.yml`，push 触发。
