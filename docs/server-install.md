# Server 安装（Linux / macOS）

完整部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本页只给最短路径。

## 一键安装

Linux（Ubuntu / Debian / CentOS 系）与 macOS（Docker Desktop 或 OrbStack 已启动）都用这一行：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh

- **不需要 root**。安装器以当前用户运行，部署在 ~/deploy；只有「机器上没装 Docker、要自动装」那一步会调 sudo。
- 不需要管道安装；命令是先落盘再执行。真用管道调用时，安装器会打印这一行并退出。
- 装完会打印**访问地址**与**登录码**，用它创建第一个管理员。登录码也在 config/deploy.env 的 BOOTSTRAP_CODE，仅在还没有管理员时有效。

参数：

    --deployment <代号>   默认 prod；目录 ~/deploy/beecodeai-<代号>/
    --port <端口>         默认 9630
    --public-url <URL>    默认自动探测（Tailscale → 默认路由 IP → 网卡兜底 → localhost）
    --install-docker      只安装 Docker 并退出（macOS 不支持，会直接提示）
    --help

## 平台前提

| 平台 | 前提 |
| --- | --- |
| Ubuntu / Debian | 没有 Docker 会自动装（阿里云 docker-ce 源） |
| CentOS Stream / Rocky / AlmaLinux / RHEL | 同上（dnf / yum） |
| 其他 Linux | 需先自己装好 Docker Engine + Compose v2；有 Docker 就能装 |
| macOS | 需先装好并启动 Docker Desktop 或 OrbStack；不代装 |
| WSL2 的 Ubuntu | 与 Ubuntu 相同；systemd 是当前 Ubuntu 的默认值，不用手工开 |

Docker 装不上时只提示，不给手工命令：自己装好 Docker 后重跑同一条命令即可。

自动装 Docker 需要**能用的软件源**：安装器用发行版自己的源装 `ca-certificates` / `curl` / `gnupg` 并解析 docker-ce 的依赖（docker-ce 包本身来自安装器内置的阿里云源）。

源不可用或很慢时，安装器会自动处理，不需要你干预：

1. 先用自己的系统源；超过 45 秒还没完成索引更新，就尝试备用镜像（阿里云）；
2. 备用镜像可用就用它把 Docker 装上（只对这次安装生效，不改你的 `/etc/apt`、`/etc/yum.repos.d`）；
3. 备用镜像装不上，就回到你自己的源继续装（会慢，不会因为这个切换失败）；
4. 系统源和备用镜像都不通才报「系统软件源与备用镜像都不可用」。

注意 docker-ce 包本身只有阿里云源：如果你的机器完全访问不到阿里云，会在装 docker-ce 那一步明确报错（不会静默卡住）。

日志里会打「提示：系统软件源较慢，尝试改用备用镜像…」或「提示：备用镜像不可用，继续用系统源（可能较慢）…」，看到这两行不是错误。

## 装完做什么

1. 浏览器打开输出的访问地址，用登录码创建管理员。
2. 网页「添加电脑」给出一行守护进程命令，在那台电脑执行。
3. 用浏览器打开 <访问地址>/about 下载客户端。

## 目录与配置

- 部署根：~/deploy/beecodeai-<deployment>/
- 配置：config/deploy.env（0600，含数据库口令与主密钥，别删）
- compose：compose.yaml（0600，值已写入，可直接 docker compose ps / logs）

## 升级 / 回滚

用新下载的 install.sh 重跑即升级：config/ 与数据卷保留，compose 重新生成。回滚用上一个离线包；数据库迁移不做自动降级，跨迁移回滚用备份恢复。

## 排障

| 现象 | 处理 |
| --- | --- |
| 端口占用 | 改 --port 重跑（例如 --port 9631） |
| 地址不对 | 改 --public-url 重跑 |
| 登录码无效 | 已经有管理员了；用原账号登录 |
| Docker 相关报错 | 确认 docker info 与 docker compose version 在**当前用户**下都能跑通 |

## 离线包

离线包（beecodeai-<buildId>/）里有两个安装器：

- install-quick.sh：一键安装（本页这套命令），只装服务端 + PostgreSQL + Meilisearch
- install.sh：原有组件安装器，能力更全（可加 Gitea / runner / 备份），行为与文档见 deploy/installer/README.md

两者**不能装在同一个部署代号上**（容器名与 compose 项目名会撞）；要用另一套就换 --deployment，或先清理旧部署。
