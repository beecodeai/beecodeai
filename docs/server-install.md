# Server 安装（Linux / macOS）

完整部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本页只给最短路径。

## 一键安装

Linux（Ubuntu / Debian / CentOS 系）与 macOS（Docker Desktop 或 OrbStack 已启动）都用这一行：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh

- **不需要 root**。安装器以当前用户运行，部署在 ~/deploy；只有「机器上没装 Docker、要自动装」和「安装本机守护进程（systemd / launchd 服务）」会调 sudo。
- 不需要管道安装；命令是先落盘再执行。真用管道调用时，安装器会打印这一行并退出。
- 装完会打印**访问地址**与**登录码**，用它给预创建的管理员设置密码（账号已经建好，不需要再填邮箱或显示名）。登录码也在 config/deploy.env 的 BOOTSTRAP_CODE，仅在还没有设置管理员密码时有效。

参数：

    --deployment <代号>   默认 prod；目录 ~/deploy/beecodeai-<代号>/
    --port <端口>         默认 9630
    --public-url <URL>    默认自动探测（Tailscale → 默认路由 IP → 网卡兜底 → localhost）
    --no-daemon           只安装服务端，不安装也不升级本机守护进程（已装的保持原样）
    --install-docker      只安装 Docker 并退出（macOS 不支持，会直接提示）
    --help

退出码：0 服务端已就绪（守护进程已装好；`--no-daemon`，或已认领但本机从没装过守护进程时也是 0）；1 安装失败（服务端没就绪或访问不到）；2 服务端已就绪、可以登录使用，但本机守护进程该装却没装好（按提示重跑即可补装）。

## 平台前提

| 平台 | 前提 |
| --- | --- |
| Ubuntu / Debian | 没有 Docker 会自动装（阿里云 docker-ce 源） |
| CentOS Stream / Rocky / AlmaLinux / RHEL | 同上（dnf / yum） |
| 其他 Linux（含 Fedora） | 需先自己装好 Docker Engine + Compose v2；有 Docker 就能装 |
| macOS | 需先装好并启动 Docker Desktop 或 OrbStack；不代装 |
| WSL2 的 Ubuntu | 与 Ubuntu 相同；systemd 是当前 Ubuntu 的默认值，不用手工开 |

安装本机守护进程需要服务管理器：Linux 用 systemd（没有 systemd 的环境加 `--no-daemon`），macOS 用 launchd。服务端放在云主机、只把自己的电脑当电脑时，加 `--no-daemon`，不要在云主机上装一个用不到的守护进程。

Docker 装不上时只提示，不给手工命令：自己装好 Docker 后重跑同一条命令即可。

自动装 Docker 的**硬前提是能访问阿里云镜像**：docker-ce 包只有阿里云这一个来源，访问不到就装不了。系统的软件源只影响依赖（`ca-certificates` / `curl` / `gnupg`、docker-ce 的依赖包）装得快不快。

源很慢或不可用时，安装器会自动改用阿里云镜像，不需要你干预：

1. 先用自己的系统源；超过 45 秒还没完成索引更新，就改用阿里云镜像（只对这次安装生效，不改你的 `/etc/apt`、`/etc/yum.repos.d`）；
2. 阿里云镜像也装不上，就直接报「无法访问阿里云镜像（docker-ce 源），Docker 装不上」，不会静默卡住、也不会退回去慢慢等。

日志里会打「提示：系统软件源较慢，改用备用镜像…」，看到这行不是错误。

## 装完做什么

1. 浏览器打开输出的访问地址，用登录码给预创建的管理员设置密码。
2. 本机守护进程已随安装装好并在线，登录后在「电脑」里能看到这台机器。其他电脑仍用「添加电脑」给的一行命令安装。
3. 用浏览器打开 <访问地址>/about 下载客户端。

## 目录与配置

- 部署根：~/deploy/beecodeai-<deployment>/
- 配置：config/deploy.env（0600，含数据库口令与主密钥，别删）
- compose：compose.yaml（0600，值已写入，可直接 docker compose ps / logs）

## 升级 / 回滚

用新下载的 install.sh 重跑即升级：config/ 与数据卷保留，compose 重新生成；已装的本机守护进程用现有配置重装（= 升级，会重启服务，正在跑的会话会短暂中断；加 --no-daemon 则不动它）。已认领但本机从没装过守护进程的部署（例如云主机）重跑只升级服务端，输出会写「守护进程 未安装（需要在「电脑」页添加这台机器）」，不算失败。回滚用上一个离线包；数据库迁移不做自动降级，跨迁移回滚用备份恢复。

## 排障

| 现象 | 处理 |
| --- | --- |
| 端口占用 | 改 --port 重跑（例如 --port 9631） |
| 地址不对 | 改 --public-url 重跑 |
| 登录码无效 | 已经有管理员了；用原账号登录 |
| Docker 相关报错 | 确认 docker info 与 docker compose version 在**当前用户**下都能跑通 |
| 守护进程没起来 | 看安装结束给的日志：Linux `sudo journalctl -u beecodeai-daemon-<代号> -n 100`；macOS `~/.beecodeai-<代号>/logs/`。修好后重跑同一条命令补装 |

## 离线包

离线包（beecodeai-<buildId>/）里有两个安装器：

- install-quick.sh：一键安装（本页这套命令），装服务端 + PostgreSQL + Meilisearch，并在本机装好守护进程（`--no-daemon` 跳过）
- install.sh：原有组件安装器，能力更全（可加 Gitea / runner / 备份），行为与文档见 deploy/installer/README.md

两者**不能装在同一个部署代号上**（容器名与 compose 项目名会撞）；要用另一套就换 --deployment，或先清理旧部署。
