# BeeCodeAI 部署运行手册

适用 buildId 形态 `YYYYMMDDHHMMSS-<git12>`。一个构建只有一个 buildId；server 镜像内自带 `/app/server-artifacts/<buildId>/`，不再挂载宿主机制品目录。

> **两套安装器**：§2 的「一键安装」用 `install-quick.sh`（推荐，本手册主线）；标有「组件安装器」的章节（§1 的 release/config/components 结构、§3、§4、§6）只适用于离线包里的 `install.sh`。那套已冻结：只维护、不改造、不在一键安装流程里。

## 1. 目录

部署根：`~/deploy/beecodeai-<deployment>/`

一键安装器（install-quick.sh）的目录：

    ~/deploy/beecodeai-<deployment>/
      compose.yaml                生成的字面量，0600（docker compose ps/logs 直接用）
      config/deploy.env           0600，共享配置与登录码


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
| `meilisearch-v1.56.1.docker` | `meilisearch:v1.56.1` |
| `gitea-1.27.3.docker` | `gitea:1.27.3` |
| `gitea-runner-0.6.1.docker` | `gitea-runner:0.6.1` |
| `node-24-bookworm-slim.docker` | `node:24-bookworm-slim` |

## 2. 安装

一键安装（推荐；在线先落盘，再执行）：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh

离线包目录内：

    ./install-quick.sh

参数、平台前提、装完输出见 [server-install.md](./server-install.md)。

安装器做这些事：

1. 以当前用户运行，**不需要 root**；只有「装 Docker」「Docker 权限不足改走 sudo docker」「安装本机守护进程」会用到 sudo。
2. 检查 Docker / Compose v2；缺 Docker 且是 Ubuntu / Debian / CentOS 系时自动装，其他系统只提示。
3. 按 uname -m 选 amd64/arm64；有 images/<arch>/ 就 docker load，否则从镜像仓库 pull。
4. 生成/复用 config/deploy.env（DB_PASSWORD、SECRET_KEY、MEILI_MASTER_KEY、BOOTSTRAP_CODE、PUBLIC_URL、PORT）。
5. 起 postgres → meilisearch → server，等 healthcheck 通过。
6. 装本机守护进程（Linux / macOS）：用登录码向服务端换预创建「管理员电脑」的安装配置，再执行服务端的安装引导；已装过则用现有配置重装（= 升级，会重启服务）。`--no-daemon` 跳过。
7. 输出访问地址、登录码、守护进程状态、配置路径、buildId、睡眠提示。

compose 写在部署根的 compose.yaml（0600，值已写入），可直接 docker compose ps / logs。

### 组件安装器（冻结，不在本流程内）

离线包里另有 install.sh：原有组件安装器，能力更全（可加 Gitea / runner / 备份），行为与文档见 [../deploy/installer/README.md](../deploy/installer/README.md)。本流程不改它、不验它；两套安装器不能装在同一部署代号上（容器名与 compose 项目名会撞）。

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

回滚：用上一个离线包重跑。server 镜像、daemon 制品、APK 都随包回退；数据库迁移不做自动降级，跨迁移回滚必须用备份恢复。Meilisearch 数据目录在容器启动时随镜像升级（`MEILI_UPGRADE_DB`），升级后旧镜像无法打开；搜索索引可重建，回滚时删除 `beecodeai-<deployment>_meilisearch-data` 卷，再从搜索管理页重建索引。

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
- 搜索重建慢 / 增量索引慢：先看容器 swap（`docker exec <meili> cat /sys/fs/cgroup/memory.swap.current`），非 0 就是索引缓冲被换出。每个索引线程固定预留 150 MiB，所以有内存上限时 `MEILI_MAX_INDEXING_THREADS` 不要超过「上限 × 40% ÷ 150 MiB」；同时让 `memswap_limit` 等于内存上限——cgroup v2 上 `mem_swappiness` 会被内核丢弃，只有 `memswap_limit` 生效。重建批次随 Meilisearch 内存预算自动调整（预算 ≥ 4 GiB 用 64 MiB / 4096 篇，否则 16 MiB / 1000 篇）；手工部署要放大批次，在 server 的 env 里把 `BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB` 设为 Meili 容器的内存上限（MiB）。
- 同一台机器上多个部署共用一个 Meilisearch 时不要同时重建：批次互相穿插，两边都变慢。Meilisearch 的默认索引线程数是「核数 ÷ 2」，它看容器内可见的 CPU 数，不看 `--cpus` 配额。
