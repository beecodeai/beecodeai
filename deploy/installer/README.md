# BeeCodeAI 部署包

这份 README 随离线包发到包根；文中提到的 `docs/...` 都在代码库里，离线包不带 `docs/`。

## 安装

离线（包目录内）：

    cd beecodeai-<buildId>
    ./install-quick.sh

在线（先落盘，再执行；不支持 curl | sh）：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
    bash /tmp/beecodeai-install.sh

可选参数（完整说明见 `docs/server-install.md`）：

    --deployment <代号>   默认 prod；本机只有一个已有部署时省略会沿用它，有多个部署时必须写明
    --port <端口>         不指定时新装自动从 9630 起找空闲，重跑沿用配置；显式指定时严格使用
    --public-url <URL>    不传自动探测；显式指定时不自动选端口，固定 9630（除非同时给 --port）
    --no-daemon           不安装也不升级本机接入器；PostgreSQL / Meilisearch / 服务端照常
    --only-server         只装服务端；PostgreSQL / Meilisearch 用 config/server.env 里的现有服务
    --help

macOS 需要 13.0 及以上；安装器不校验系统版本，低于 13.0 时桌面端二进制可能无法运行。

部署根：~/deploy/beecodeai-<deployment>/

- `compose.yaml`：0600，值已写入，`docker compose ps/logs`（podman 环境是 `podman compose`）直接用
- `config/deploy.env`：0600，部署配置与登录码
- `config/server.env`：0600，只有 `--only-server` 才有，放外部 PostgreSQL / Meilisearch / Gitea 连接信息

## 多个访问地址（可选）

在 `config/deploy.env` 加一行（逗号分隔的完整 URL，写其他设备能连上的地址，不要写 localhost）：

    PUBLIC_URLS=http://192.168.1.20:9630

重跑安装命令后生效：安装面板的「服务器地址」可在这些地址之间切换。

默认安装 postgres、meilisearch、server，并在本机装好接入器（`--no-daemon` 跳过）。

## 只装服务端

PostgreSQL 与 Meilisearch 由外面维护时：先在 `config/server.env` 写 `BEECODEAI_SERVER_DATABASE_URL`、`BEECODEAI_SERVER_MEILISEARCH_URL`、`BEECODEAI_SERVER_MEILISEARCH_API_KEY`（其余可选键、外部网络与模式互换后果见 `docs/deployment-runbook.md` §2.1），再跑：

    ./install-quick.sh --deployment <代号> --only-server

装完会等 `/api/server/health` 就绪才打印结果；数据库或搜索连不上会打 server 日志并以退出码 1 结束。

## 升级

用新构建的 `install-quick.sh` 重跑。重跑可以省略 `--deployment`：本机只有一个部署时沿用它；有多个部署时必须写明，否则直接失败。`config/` 保留，`compose.yaml` 重新生成；命名数据卷不动。外部数据库部署重跑时必须照样带 `--only-server`；不带参数会切回默认装法（内置数据库），安装器会提示数据源变化，原数据不会自动迁移。回滚用上一个离线包；跨数据库迁移的回滚必须用备份恢复。

## 独立工具（不在安装流程里）

清理旧 server 镜像（默认保留最近 3 个）：

    sudo ./cleanup-server-images.sh

备份由 `deploy/backup/` 提供参考脚本（不在安装流程里，也不注册任何服务）：复制 `backup.sh` 与 `backup.env.example`，按 `deploy/backup/README.md` 配置。

## 运维与排障

见 `docs/deployment-runbook.md` §3（运维）、§8（排障）。

## 仓库内验收（开发）

安装器的验收只验当前代码库：不连正式站点、不依赖云端或线上部署，上报接口不可用也要求安装成功；做法与命令见 `docs/development.md`「安装器验收」。
