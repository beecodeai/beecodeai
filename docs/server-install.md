# Server 安装（Linux / macOS）

完整部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本页只给最短路径。

安装统计与隐私：安装器会上报安装结果、系统与版本、安装权限类型，说明见[隐私政策](https://code.ezboti.com/privacy/)。

## 一键安装

Linux（Ubuntu / Debian / CentOS 系 / Fedora / Alibaba Cloud Linux 3 / TencentOS Server 3）与 macOS 13.0 及以上（Docker Desktop 或 OrbStack 已启动）都用这一行：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh

- **不需要 root**。安装器以当前用户运行，部署在 ~/deploy；只有「机器上没装 Docker、要自动装」和「安装本机接入器（systemd / launchd 服务）」会调 sudo。
- 不需要管道安装；命令是先落盘再执行。真用管道调用时，安装器会打印这一行并退出。
- 装完会打印**访问地址**与**登录码**，用它给预创建的管理员设置密码（账号已经建好，不需要再填用户名或显示名）。登录码也在 config/deploy.env 的 BOOTSTRAP_CODE，仅在还没有设置管理员密码时有效。
- 有多块网卡（局域网 + Tailscale）时，可在 `config/deploy.env` 写 `PUBLIC_URLS=http://192.168.1.20:9630,http://100.64.0.10:9630`，重跑安装命令后安装面板可以切换地址；不写就只有默认地址。

参数：

    --deployment <代号>   默认 prod；目录 ~/deploy/beecodeai-<代号>/
                          本机只有一个已有部署时省略会沿用它，有多个部署时必须写明
    --port <端口>         服务端端口；不指定时新装自动从 9630 起找空闲，重跑沿用配置；
                          显式指定时严格使用
    --public-url <URL>    默认自动探测（Tailscale → 默认路由 IP → 网卡兜底 → localhost）；
                          显式指定时不自动选端口，固定 9630（除非同时给 --port）
    --no-daemon           不安装也不升级本机接入器；PostgreSQL / Meilisearch / 服务端照常
    --only-server         不启动 PostgreSQL / Meilisearch，连接 config/server.env 里的现有服务；不安装本机接入器。
                          外部数据库模式；重跑要继续用它，必须照样带这个参数
    --install-docker      运维/排障用：只安装 Docker 并退出，不进入产品的一键安装流程
                          （不写部署配置、不装服务、不上报；macOS 与 podman 壳环境不支持，会直接提示）
    --run-as <用户名>      以 root 运行时：先判断该用户能不能用 Docker，能用就直接跳过去；
                          不能用才装/启动 Docker、补 Compose、能授权就加 docker 组，然后交棒给该用户安装。
                          显式传入时优先于「sudo 进来自动降权」；桌面端在 WSL 里使用
    --help

新装且没有配置过端口时，安装器只按当前正在监听的端口自动选（从 9630 起最多向后找 100 个）；同一台机器上有多个部署时，请自己用 `--port` 指定。显式 `--port` 被占用会在启动前失败；显式 `--public-url` 不自动换端口。监听表读不到时跳过检测，按默认或显式端口继续安装，端口真被占会在启动时失败。

退出码：0 服务端已就绪（默认装法还要求接入器已装好；`--no-daemon`、`--only-server`，或已认领但本机从没装过接入器时也是 0）；1 安装失败（服务端没就绪或访问不到）；2 服务端已就绪、可以登录使用，但本机接入器该装却没装好（按提示重跑即可补装）。

## 平台前提

| 平台 | 前提 |
| --- | --- |
| Ubuntu / Debian | 没有 Docker 会通过 apt 自动安装 |
| CentOS 7 / CentOS Stream / Rocky / AlmaLinux / Oracle Linux | 通过 dnf / yum 自动安装；CentOS 7 用 el7 包（docker-ce 26.1，上游最后一批） |
| RHEL 8 / 9 / 10 | 通过 dnf / yum 自动安装；需要系统订阅源可用 |
| RHEL 7 | 不自动装（已 EOL；docker-ce 没有 rhel/7 仓库）。先按官方文档装好 Docker Engine + Compose v2，或升级系统 |
| Fedora | 自动安装（`fedora/<版本>` 源） |
| Alibaba Cloud Linux 3 / TencentOS Server 3 | 自动安装（el8 包，docker-ce 26.1；依赖用系统自带源） |
| 只有 podman（+ compose provider）的 Linux | 用 podman 承载，不另装 Docker；见下面「podman」。同时有可用 Docker 时优先 Docker |
| 其他 Linux | 先按 https://docs.docker.com/engine/install/ 自己装好 Docker Engine + Compose v2，再重跑 |
| macOS | 13.0 及以上；低于 13.0 不在支持范围（安装器不校验版本，但桌面端二进制的 minos 是 13.0，可能无法运行）。需先装好并启动 Docker Desktop 或 OrbStack；不代装 |
| WSL2 的 Ubuntu | 与 Ubuntu 相同；systemd 是当前 Ubuntu 的默认值，不用手工开。桌面端会用 root 准备 Docker 并切换回当前用户安装，不需要 sudo 密码，也不依赖 Docker Desktop |

安装本机接入器需要服务管理器：Linux 用 systemd（没有 systemd 的环境加 `--no-daemon`），macOS 用 launchd。服务端放在云主机、只把自己的电脑当电脑时，加 `--no-daemon`，不要在云主机上装一个用不到的接入器。

平台边界：

- 安装器只提供 HTTP。需要 HTTPS 请自备反向代理，并把 `--public-url` 填成外部可达地址。
- 默认自动探测是 IPv4；IPv6-only 网络请显式传 `--public-url`。
- WSL2 的自动探测地址可能是 NAT 内网，跨设备访问也请显式传 `--public-url`。
- 不支持 `DOCKER_HOST` / 远程 Docker context；安装器只操作本机 Docker。
- 没有实测最低配置；1 GiB 以下不保证可用（脚本会把 Meilisearch 与数据库压到最低配额）。
- 机器设置了 `http_proxy` 时，接入器下载会走代理；`PUBLIC_URL` 是内网地址时，把该主机加入 `no_proxy`。

Docker 在跑但缺 Compose v2 插件时，安装器会自动补装；补装失败才提示先装好 `docker-compose-plugin` 再重跑。

## podman

已有可用的 `podman compose`（包括 `docker` 由 podman 提供的情况）时，安装器用 podman 承载，不另装 Docker，也不自动卸载 podman-docker。只有 podman 二进制、没有 compose provider 时不算可用引擎，安装器照常装 Docker（podman 保持不动）；只有 `docker` 是 podman 壳且没有 provider 时，安装器才停下并给出下面这条命令。

- 用 rootful（非 root 时走 sudo）：rootless 的容器退出登录/重启后不会自己回来。
- 需要 compose provider（`podman-compose`）：Fedora / Alibaba Cloud Linux 3 / TencentOS 3 用 `sudo dnf install -y podman-compose`（TencentOS 3 先装 `epel-release`）。
- 与 Docker 的差异：`memswap_limit` 不生效（Meilisearch 的 swap 上限是内存的 2 倍）；日志按 max-size 截断（conmon < 2.2 不轮转）；重启机器由 `podman-restart.service` 拉起容器（安装器会启用它，所以 compose 里用 `restart: always`）。

## 自动安装 Docker 时的软件源

**Ubuntu / Debian（apt）**

- 系统依赖先用本机配置的软件源，备用镜像依次为中科大、腾讯云。切换只对本次安装生效，不改系统源配置。
- Docker CE 优先用中科大，备用为腾讯云。如果系统依赖已切到腾讯云，Docker CE 也直接用腾讯云。安装成功后，安装器将最终使用的 Docker CE 源写入 `/etc/apt/sources.list.d/docker.list`，供后续更新。

连接失败或索引更新 45 秒未完成时，安装器会切换到下一个镜像。下载软件包时，每 45 秒检查一次进度。如果还没下完，且这段时间内软件包缓存净增不足 10,000,000 字节，也会切换镜像。一起下载系统依赖和 Docker 时，两类源有备用就一起切换。看到「系统软件源较慢或不可用，切换到中科大镜像…」等提示时，等待安装继续即可。

最后一组源允许慢慢下完，连接失败会报错。软件包下载完成后，本地安装不受 45 秒限制。

**使用 dnf / yum 的系统**

Docker CE 包从阿里云镜像下载，需要能访问该镜像。系统依赖优先用本机软件源。索引更新失败或超过 45 秒时，有可用备用镜像的发行版会临时改用阿里云镜像。

## 只装服务端（--only-server）

PostgreSQL 与 Meilisearch 由外面维护时用这个模式。首次安装时 `config/` 还不存在，先建目录再写连接信息（`config/server.env`，0600）：

    mkdir -p ~/deploy/beecodeai-<代号>/config
    $EDITOR ~/deploy/beecodeai-<代号>/config/server.env

至少要这三行：

    BEECODEAI_SERVER_DATABASE_URL=postgresql://<用户>:<口令>@<主机>:5432/<库名>
    BEECODEAI_SERVER_MEILISEARCH_URL=http://<主机>:7700
    BEECODEAI_SERVER_MEILISEARCH_API_KEY=<密钥>

可选：`BEECODEAI_SERVER_MEILISEARCH_INDEX`、`BEECODEAI_SERVER_MEILISEARCH_MEMORY_MB`、`BEECODEAI_SERVER_GITEA_*`、`BEECODEAI_SERVER_OIDC_*`；外部服务在自定义 Docker 网络上时，在 `config/deploy.env` 写 `EXTERNAL_NETWORK=<网络名>`。完整键表、模式互换后果与就绪校验见 [deployment-runbook.md](./deployment-runbook.md) §2.1。

## 装完做什么

1. 浏览器打开输出的访问地址，用登录码给预创建的管理员设置密码。
2. 首次进入会引导选一个编程引擎、配置模型 API Key；本机接入器已随安装装好并在线，登录后在「电脑」里能看到这台机器。
3. 只有想把任务分到更多电脑时，才用「添加电脑」给的一行命令安装；想在其他设备用客户端，打开 <访问地址>/help，在「下载安装包」里选择对应平台。

## 目录与配置

- 部署根：~/deploy/beecodeai-<deployment>/
- 配置：config/deploy.env（0600，含数据库口令与主密钥，别删）
- 外部依赖：config/server.env（0600，只有 `--only-server` 才有，含外部数据库与搜索的连接信息，别删）
- compose：compose.yaml（0600，值已写入，可直接 `docker compose ps / logs`；podman 环境用 `podman compose ps / logs`）

## 升级 / 回滚

用新下载的安装脚本重跑即升级（可省略 `--deployment`：本机只有一个部署时沿用它，有多个部署时必须写明，否则直接失败）：config/ 与数据卷保留，compose 重新生成；已装的本机接入器用现有配置重装（= 升级，会重启服务，正在跑的会话会短暂中断；加 `--no-daemon` 则不动它）。**外部数据库部署重跑时必须照样带 `--only-server`**；不带参数会切回默认装法（内置数据库），安装器会提示数据源变化，原数据不会自动迁移。已认领但本机从没装过接入器的部署（例如云主机）重跑只升级服务端，输出会写「接入器 未安装（需要在「电脑」页添加这台机器）」，不算失败。`--only-server` 不装也不升级接入器。回滚用上一个离线包；数据库迁移不做自动降级，跨迁移回滚用备份恢复。

## 排障

下面说「重跑同一条命令」时，如果这台机器上有多个部署，按「升级 / 回滚」里的代号规则带上 `--deployment <代号>`。

| 现象 | 处理 |
| --- | --- |
| 重跑时端口被占 | 用 --port 换一个空闲端口重跑（例如 --port 9631）；新装会自动避开当前已监听的端口，不需要手工改 |
| 地址不对 | 改 --public-url 重跑 |
| 登录码无效 | 已经有管理员了；用原账号登录 |
| Docker 相关报错 | 确认 `docker info` 与 `docker compose version` 在**当前用户**下都能跑通；podman 环境是 `podman info` 与 `podman compose version` |
| 包管理器被占用 | 系统里另一个 dnf / yum / apt 还在跑（典型是首次开机 cloud-init 的系统更新）：等它结束后重跑同一条命令（安装器最多等约 40 秒就停，不会改用备用镜像、也不会报成网络错误） |
| 接入器没起来 | 看安装结束给的日志：Linux `sudo journalctl -u beecodeai-daemon-<代号> -n 100`；macOS `~/.beecodeai-<代号>/logs/`。修好后重跑同一条命令补装 |
| 接入器报 `status=203/EXEC`（RHEL 系 SELinux） | systemd 不能执行用户主目录下的 `user_home_t`。安装器会把 `~/.beecodeai-<代号>/bin` 标成 `bin_t`（新写入的二进制继承该标签）；`ls -Z` 看到还是 `user_home_t` 时重跑同一条命令即可重新打标 |
| `--only-server` 报「服务端没有就绪」 | 看 `docker compose logs server`（podman 环境 `podman compose logs server`）；数据库连不上多半是 `config/server.env` 的 URL 或 `EXTERNAL_NETWORK` 不对 |

## 离线包

离线包（beecodeai-<buildId>/）除 `install-quick.sh`（本页这套命令），还有两个独立工具：`cleanup-server-images.sh`（旧镜像清理）与 `backup/`（备份参考脚本，不安装）；配法见 [deployment-runbook.md](./deployment-runbook.md) §6、§7。

`installers/` 里放这个构建的 Windows 安装程序和安卓主机版 APK：镜像内不再带这两项，内网客户直接从包里拿，不用事后上网找。Windows 是 ZIP，解压后双击安装；没有开 `--with-app-server` 的构建不含主机版 APK，`installers/README.md` 会写明。
