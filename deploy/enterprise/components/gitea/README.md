# Gitea 组件（内网 Git + Actions Runner）

客户没有内网 Git、或需要交钥匙时使用。Gitea 与 PostgreSQL、Server 是同一套部署里的独立组件：共用 `deploy.env`、网络和卷，但可以单独安装、升级、卸载。

## 安装

### 一键全量（默认包含 Gitea）

~~~bash
sudo ./deploy.sh install --public-url http://<host>:9630
~~~

### 单独安装

Gitea 需要一个已存在的 PostgreSQL 数据库/角色。可以用本包的 PostgreSQL 组件，也可以用客户自己的 PG：

~~~bash
# 用本包 PostgreSQL（先把 DB 密码写进 0600 文件，避免进 argv）
umask 077; printf '%s' '<password>' > /root/gitea-db.pw
sudo ./deploy.sh postgres install
sudo ./deploy.sh postgres create-db --database gitea --user gitea --password-file /root/gitea-db.pw

# 安装 Gitea（root URL 默认 http://<PUBLIC_HOST>:13300）
sudo ./deploy.sh gitea install \
  --database-host <pg-host> --database-port 5432 \
  --database-name gitea --database-user gitea \
  --database-password-file /root/gitea-db.pw
rm -f /root/gitea-db.pw
~~~

外部 PG 的 database/role 需要客户 DBA 预创建；安装器只验证连接，不建库。数据目录里已有 SQLite 的 `app.ini` 或 `gitea.db` 时直接报错，不迁移、不删除。

如果 PG 在 Docker 网络里，加 `--database-network <network>`；远程 PG 用默认部署网络即可（容器有出站）。

## 默认值

- 数据目录：`<data-dir>/gitea`
- HTTP / SSH：13300 / 13322
- 管理员：`admin`，密码随机生成并写入 `<data-dir>/gitea/admin-password`（0600）
- Gitea URL：`http://<PUBLIC_HOST>:13300`，可用 `--gitea-root-url` 覆盖
- Runner：默认安装 `act_runner`，job 镜像 `node:24-bookworm-slim`；`--no-runner` 跳过，`--runner` 重新启用；开关持久化为 `GITEA_RUNNER_ENABLED=0/1`
- 数据库：PostgreSQL，database/role 默认 `gitea`

## 运维

~~~bash
sudo ./deploy.sh gitea status     # 容器、URL、数据库、Runner
sudo ./deploy.sh gitea upgrade    # 用新离线包里的镜像升级
sudo ./deploy.sh gitea uninstall  # 删除容器，保留数据
sudo ./deploy.sh gitea configure-oidc --deployment <代号> --server-public-url <Server URL>
~~~

`gitea uninstall` 不会自动清空 Server 的 `GITEA_*` 配置。确认 Server 不再使用这个 Gitea 后，执行：

~~~bash
sudo ./deploy.sh server install --deployment <代号> --clear-gitea
~~~

这只清 `deploy.env` 里的 Server 键；App 数据库里已保存的 Gitea 配置行需要在管理界面手动清理。

一键安装会先 `--skip-oidc` 起 Gitea，等 Server OIDC 配置完成后再自动执行 `configure-oidc`；跨机/跨部署时手动执行同一条命令。`configure-oidc` 同名登录源已存在时跳过；不存在时才创建并重启 Gitea 加载。跨机 Server 需要在目标机重跑 `server install --gitea-endpoint-file <data-dir>/endpoints/gitea.env`。

## 使用

1. 浏览器打开 `GITEA_ROOT_URL`，用 `admin` 和 `admin-password` 登录。
2. 建仓库；HTTPS 推送用 Web 里生成的 access token，SSH 推送先上传公钥。
3. CI：仓库里放 `.gitea/workflows/ci.yml`，push 触发；Runner 已注册。

## 客户端：tea CLI（可选）

Gitea 官方 CLI 是 tea。在 daemon 主机安装并登录后，可创建 / 查看 / 合并 PR；`--git-credentials` 会注册 git credential helper，HTTPS clone/push 免密。

~~~bash
# 以 0.15.0 为例；二进制与 sha256 见 https://gitea.com/gitea/tea/releases
curl -fsSLO https://gitea.com/gitea/tea/releases/download/v0.15.0/tea-0.15.0-linux-amd64
curl -fsSL -o checksums.txt https://gitea.com/gitea/tea/releases/download/v0.15.0/checksums.txt
sha256sum -c --ignore-missing checksums.txt
install -m 0755 tea-0.15.0-linux-amd64 ~/.local/bin/tea

GITEA_SERVER_TOKEN="$(cat /path/to/token)" ~/.local/bin/tea logins add \
  --name gitea --url http://<gitea>:13300/ --git-credentials
~/.local/bin/tea logins default gitea
~~~

## 运行期网络前提

| 环节 | 需要公网 | 说明 |
|---|---|---|
| 安装（镜像、PostgreSQL 连接） | 否 | 镜像随离线包；PG 连接需预先可用 |
| job 镜像 | 否 | 随包预置 |
| actions/checkout 等 action | 默认是 | 受限出口可把 `[actions] DEFAULT_ACTIONS_URL` 指向内网镜像 |
| 模型 API | 是 | 私有化不等于完全离线 |

## 运维边界

Gitea 数据由 `deploy/enterprise/backup` 按 `WITH_GITEA=1` 一并备份。生产使用前请自行评估 docker.sock 的权限影响，并按需改用 rootless / dind / 宿主机执行等 Runner 模式。
