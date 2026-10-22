# 可选内网 Gitea 部署（离线包 git/ 子树）

客户没有内网 Git、或需要交钥匙时，用本目录部署一个轻量的内网 Git（Gitea + Gitea Actions Runner）。
客户已有 GitLab / Gitee 私有化 / 其他 Git 时优先复用，不要使用本组件。

## 内容

- install-git.sh：一条命令安装 / 卸载
- images/gitea-1.27.3.docker、images/act_runner-0.6.1.docker、images/node-24-bookworm-slim.docker：离线镜像

## 前提

- 宿主机有 Docker（daemon 可连、可运行容器）
- 一个可达的 PostgreSQL 17（Gitea 不再支持 SQLite）；database/role 需预创建
- HTTP / SSH 端口空闲（默认 13300 / 13322）
- Runner 执行 CI job 需要挂载 docker.sock（CI job 可起容器）

PostgreSQL 预创建（由 PG 组件/客户 DBA 执行一次）：

~~~sql
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'gitea') THEN
    CREATE ROLE gitea LOGIN PASSWORD '<password>';
  ELSE
    ALTER ROLE gitea LOGIN PASSWORD '<password>';
  END IF;
END
$$;
~~~

~~~bash
psql -c "CREATE DATABASE gitea OWNER gitea"   # 仅当库不存在
psql -c "ALTER DATABASE gitea OWNER TO gitea"
~~~

安装器只验证连接，不建库；库/角色不存在时会在启动前直接报错。数据目录里已有 SQLite 的 `app.ini` 或 `gitea.db` 时也会直接报错，不迁移、不删除。

## 安装

~~~
cd <离线包>/git
GIT_HOST_ADDR=<可被访问的域名或 IP> \
GIT_DB_HOST=<pg-host> GIT_DB_PORT=5432 \
GIT_DB_NAME=gitea GIT_DB_USER=gitea GIT_DB_PASSWORD=<password> \
GIT_DB_NETWORK=<docker-network-or-empty> \
bash install-git.sh install
~~~

如果 PG 在 Docker 网络里，`GIT_DB_NETWORK` 指向该网络；Gitea 会加入这个网络。远程 PG 可留空（默认走 bridge）。

默认值：

- 数据目录：~/deploy/gitea
- HTTP / SSH：13300 / 13322
- 管理员：admin / admin@localhost，密码随机生成并写入 <数据目录>/admin-password（0600）
- network：beecodeai-git（可用 GIT_NETWORK 覆盖）
- 数据库：PostgreSQL，database/role 默认 gitea

安装完成后输出浏览器地址、SSH 地址、仓库 URL 模板与卸载命令。

## 使用

1. 浏览器打开安装输出的 Gitea 地址，用管理员登录。
2. 建仓库；HTTPS 推送用 Web 里生成的 access token（Settings → Applications），SSH 推送先上传公钥。
3. CI：仓库里放 .gitea/workflows/ci.yml，push 触发；Runner 已注册为 online。

## 客户端：安装 / 配置 tea CLI（可选）

Gitea 官方 CLI 是 tea。在 daemon 主机（Agent 运行处）安装并登录后，可用它创建 / 查看 / 合并 PR；登录时加 --git-credentials 会注册 git credential helper，git HTTPS clone / push 免密。

以 0.15.0 为例（各平台二进制与 sha256 见 https://gitea.com/gitea/tea/releases ）：

~~~
# 1) 下载对应平台二进制，并按同目录 checksums.txt 校验 sha256
curl -fsSLO https://gitea.com/gitea/tea/releases/download/v0.15.0/tea-0.15.0-linux-amd64
curl -fsSL -o checksums.txt https://gitea.com/gitea/tea/releases/download/v0.15.0/checksums.txt
sha256sum -c --ignore-missing checksums.txt

# 2) 安装到 PATH 目录（示例 ~/.local/bin；macOS 常用 /usr/local/bin）
install -m 0755 tea-0.15.0-linux-amd64 ~/.local/bin/tea

# 3) 登录并注册 git credential helper（token 从 Gitea 的 Settings → Applications 生成，写 0600 文件）
GITEA_SERVER_TOKEN="$(cat /path/to/token)" ~/.local/bin/tea logins add \
  --name gitea --url http://<gitea>:13300/ --git-credentials
~/.local/bin/tea logins default gitea
~/.local/bin/tea logins list

# 4) 卸载
~/.local/bin/tea logins delete gitea
rm -f ~/.local/bin/tea
~~~

- token 经环境变量 GITEA_SERVER_TOKEN 传给 tea，避免进 argv；临时文件用完即删。
- 客户不需要 CLI 时可跳过本节；艺爪编程接入 Gitea 的说明见 docs/gitea-integration.md。

## 运行期网络前提

| 环节 | 需要公网 | 说明 |
|---|---|---|
| 安装（镜像、PostgreSQL 连接） | 否 | 镜像随离线包；PG 连接需预先可用 |
| job 镜像 | 否 | 随包预置 |
| actions/checkout 等 action | 默认是 | 受限出口可把 [actions] DEFAULT_ACTIONS_URL 指向内网镜像 |
| 模型 API | 是 | 私有化不等于完全离线 |

## 运维边界

独立安装（本目录）只做安装、初始化、卸载；不含备份、升级、安全补丁等长期运维。集成部署（`deploy.sh --with-gitea`）的 Gitea 数据由 `deploy/enterprise/backup` 一并备份。生产使用前请自行评估 docker.sock 的权限影响，并按需改用 rootless / dind / 宿主机执行等 Runner 模式。

## 卸载

~~~
bash <数据目录>/install-git.sh uninstall
~~~

默认保留镜像；要连镜像一起删除，加 GIT_REMOVE_IMAGES=1。

## 环境变量

GIT_DATA_DIR / GIT_HTTP_PORT / GIT_SSH_PORT / GIT_HOST_ADDR / GIT_ADMIN_USER / GIT_ADMIN_PASSWORD / GIT_ADMIN_EMAIL / GITEA_IMAGE / RUNNER_IMAGE / GIT_JOB_IMAGE / GIT_PROJECT / GIT_NETWORK / GIT_DB_HOST / GIT_DB_PORT / GIT_DB_NAME / GIT_DB_USER / GIT_DB_PASSWORD / GIT_DB_SSL_MODE / GIT_DB_NETWORK / GIT_OIDC_NAME / GIT_OIDC_CLIENT_ID / GIT_OIDC_CLIENT_SECRET / GIT_OIDC_DISCOVERY_URL。

`GIT_OIDC_*` 全部提供时，安装器会执行一次 `gitea admin auth add-oauth`；已存在同名登录源时跳过。
