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

    --deployment <代号>   默认 prod
    --port <端口>         默认 9630
    --public-url <URL>    不传自动探测
    --no-daemon           不安装也不升级本机守护进程；PostgreSQL / Meilisearch / 服务端照常
    --only-server         只装服务端；PostgreSQL / Meilisearch 用 config/server.env 里的现有服务
    --help

部署根：~/deploy/beecodeai-<deployment>/

- `compose.yaml`：0600，值已写入，`docker compose ps/logs` 直接用
- `config/deploy.env`：0600，部署配置与登录码
- `config/server.env`：0600，只有 `--only-server` 才有，放外部 PostgreSQL / Meilisearch / Gitea 连接信息

默认安装 postgres、meilisearch、server，并在本机装好守护进程（`--no-daemon` 跳过）。

## 只装服务端

PostgreSQL 与 Meilisearch 由外面维护时：先在 `config/server.env` 写 `BEECODEAI_SERVER_DATABASE_URL`、`BEECODEAI_SERVER_MEILISEARCH_URL`、`BEECODEAI_SERVER_MEILISEARCH_API_KEY`（其余可选键、外部网络与模式互换后果见 `docs/deployment-runbook.md` §2.1），再跑：

    ./install-quick.sh --deployment <代号> --only-server

装完会等 `/api/server/health` 就绪才打印结果；数据库或搜索连不上会打 server 日志并以退出码 1 结束。

## 升级

用新构建的 `install-quick.sh` 重跑。`config/` 保留，`compose.yaml` 重新生成；命名数据卷不动。回滚用上一个离线包；跨数据库迁移的回滚必须用备份恢复。

## 独立工具（不在安装流程里）

清理旧 server 镜像（默认保留最近 3 个）：

    sudo ./cleanup-server-images.sh

备份（只支持默认装法，即本机 PostgreSQL 容器）：

    sudo python3 ./backup/install.py --deployment <deployment> --deploy-root ~/deploy/beecodeai-<deployment>

## 运维与排障

见 `docs/deployment-runbook.md` §3（运维）、§8（排障）、§9（从旧组件安装器迁移）。
