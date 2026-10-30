# BeeCodeAI 部署运行手册

适用 buildId 形态 `YYYYMMDDHHMMSS-<git12>`。一个构建只有一个 buildId；server 镜像内自带 `/app/server-artifacts/<buildId>/`，不再挂载宿主机制品目录。

## 1. 目录

部署根：`~/deploy/beecodeai-<deployment>/`

    release/                      root:root 0755，升级整体替换
      install.sh                  生成的一体化安装器
      README.md
      components/
        lib/{common.sh,images.env}
        postgres|meilisearch|gitea|server|gitea-runner/
      backup/
      docker-install.sh
      cleanup-server-images.sh
    config/                       安装用户 0700，升级保留
      deploy.env
      components/<c>/
        <c>.env                   用户可编辑
        compose.env               生成，0600
        compose.yaml              生成字面量，0600
        <c>.output.env            组件间输出
      backup-status/

没有 `data/`、`endpoints/`、`server-artifacts/`、`.env`、`install-complete`。数据库、附件、Gitea 数据都在 Docker named volume。

### 镜像

| 文件 | 镜像 |
| --- | --- |
| `beecodeai-server.docker` | `beecodeai-server:<buildId>` |
| `postgres-17.11-bookworm.docker` | `postgres:17.11-bookworm` |
| `meilisearch-v1.53.1.docker` | `meilisearch:v1.53.1` |
| `gitea-1.27.3.docker` | `gitea:1.27.3` |
| `gitea-runner-0.6.1.docker` | `gitea-runner:0.6.1` |
| `node-24-bookworm-slim.docker` | `node:24-bookworm-slim` |

## 2. 安装

离线包目录内：

    cd beecodeai-<buildId>
    ./install.sh

在线（先落盘）：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
    sudo bash /tmp/beecodeai-install.sh

可选参数：

    --deployment <代号>   默认本包构建代号；传了换部署根
    --port <端口>         默认 9630
    --public-url <URL>    不传自动探测
    --help

安装器做这些事：

1. 非 root 自动 sudo；只允许通过 sudo 以普通用户执行。
2. 检查 Docker/Compose，必要时运行 `docker-install.sh`；检查 6 GiB 可用空间。
3. 按 `uname -m` 选 amd64/arm64；有 `images/<arch>/` 就 `docker load`，否则从 `IMAGE_REGISTRY` pull。
4. 创建/保留 `config/deploy.env`；生成缺失的 DB_PASSWORD、SECRET_KEY、BOOTSTRAP_CODE、OIDC secret。
5. 展开 `release/`，再依次运行 postgres → meilisearch → server；Gitea 不默认装。
6. 输出 Server URL、buildId、部署根、配置路径。

`config/deploy.env` 是共享配置；组件自己的端口/镜像/外部 DB 放在 `config/components/<c>/<c>.env`。不要手工改 `compose.env`/`compose.yaml`，重跑安装器会覆盖。

## 3. 组件运维

    cd ~/deploy/beecodeai-<deployment>/config/components/server
    sudo docker compose ps
    sudo docker compose logs -f
    sudo docker compose down

`compose.yaml` 是字面量（`name:` 与所有 `environment` 值已展开），不需要 `--env-file` 或 `-p`。手工 `docker compose up -d` 等价于安装器启动。

## 4. Gitea / runner

### Gitea

需要 Gitea 时：

    sudo ~/deploy/beecodeai-<deployment>/release/components/gitea/install.sh
    sudo ~/deploy/beecodeai-<deployment>/release/install.sh

第一步装 Gitea、建 named volume `beecodeai-<d>_gitea-data`、写 admin 密码和 OIDC；第二步让 Server 读 Gitea endpoint 并重启。

Gitea 数据在 volume 内，不再使用 `data/gitea` bind mount。备份从 volume mountpoint 读取。

离线限制：Gitea 组件本身从离线包安装，但 daemon 配置 Gitea 身份时会从 Gitea 官方 `dl.gitea.com` 下载 `tea` 0.16.0；完全离线环境不支持自动安装，需先在 daemon 主机手工安装 `tea`。

### runner

runner 必须独立 VM，不装在被部署机：

    scp -r release/components/gitea-runner <runner-vm>:/tmp/
    scp -r <离线包>/images/amd64 <runner-vm>:/tmp/images
    sudo /tmp/gitea-runner/install.sh --images-dir /tmp/images \
      --endpoint-file /path/to/gitea-runner-registration.env

runner 数据在 `/var/lib/beecodeai-gitea-runner-<d>`；在线时可省略 `--images-dir`，直接 pull。

## 5. 升级与回滚

升级：用新构建的 `install.sh` 重跑。`config/` 和 named volume 保留，`release/` 删掉重展开；server 组件新容器 healthy 后才把 `SERVER_BUILD_ID` 写进 `config/deploy.env`，失败仍记录旧 buildId。

回滚：用上一个离线包重跑。server 镜像、daemon 制品、APK 都随包回退；数据库迁移不做自动降级，跨迁移回滚必须用备份恢复。

升级后旧 `beecodeai-server:<buildId>` 镜像不会自动删。清理：

    sudo ~/deploy/beecodeai-<deployment>/release/cleanup-server-images.sh

默认保留最近 3 个。

## 6. 备份 / 恢复

安装备份：

    sudo python3 ~/deploy/beecodeai-<deployment>/release/backup/install.py \
      --deployment <d> --deploy-root ~/deploy/beecodeai-<d>

备份内容：Postgres dump、附件 volume、`config/deploy.env`、Gitea 仓库 + 数据库 dump + 实例文件、MANIFEST，统一进 restic。Gitea 从 container 的 `/data` 挂载点读取，兼容 named volume。

恢复前先：

    docker load -i <离线包>/images/<arch>/beecodeai-server.docker

恢复脚本会检查目标 buildId 镜像存在；不存在直接失败，不再要求宿主制品目录。

## 7. 从旧布局迁移

旧布局（包根 `deploy.env`、`data/`、`data/gitea`、`data/endpoints`、`server-artifacts/`）不自动迁移，避免“看起来升级、实际重装”。

建议顺序：

1. 停旧 server/gitea/postgres 容器，记录旧 `SERVER_BUILD_ID` 和卷名。
2. 把旧 `deploy.env` 中的 DEPLOYMENT/PORT/PUBLIC_URL/DB_PASSWORD/SECRET_KEY/BOOTSTRAP_CODE/OIDC secret 填入新 `config/deploy.env`；组件键迁到 `config/components/<c>/<c>.env`。
3. Gitea 旧 bind 数据迁到 named volume：新建 volume，`docker run --rm -v <vol>:/target -v <旧 data/gitea>:/source alpine cp -a /source/. /target/`；确认后旧目录再删。
4. Postgres 旧 volume 名不变则直接复用；变了用 dump/restore。
5. 用新包安装；确认 `/dl/<buildId>/`、server health、Gitea 登录、runner 注册都正常后，再删旧目录和旧镜像。

## 8. 排障

- `/dl` 404：确认镜像内 `/app/server-artifacts/<buildId>/metadata.json` 存在，且 `BEECODEAI_SERVER_ARTIFACTS_DIR` 指向它。
- 安装器报镜像缺失：离线包 `images/<arch>/` 不完整；在线检查 `IMAGE_REGISTRY` 和 TCR 凭据。
- compose 渲染失败：先跑组件 `install.sh`，不要单独 `docker compose up` 模板；模板需要 `compose.env`。
- Gitea 启动失败：检查 `config/components/gitea/gitea.output.env` 的 DB 端口/网络和 `beecodeai-<d>_gitea-data` volume 权限（uid 1000）。
- 端口冲突：改 `config/deploy.env` 的 PORT 后重跑安装器；组件端口改各自 `<c>.env` 后重跑对应组件。
