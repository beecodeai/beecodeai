# Server 安装（Linux + Docker）

完整部署手册见 [deployment-runbook.md](./deployment-runbook.md)。本页只给最短路径。

## 本地试用

    docker compose up -d --build

首次管理员用 `docker compose logs server | grep BEECODEAI_SERVER_BOOTSTRAP_CODE` 打印的登录码，在 http://localhost:9630 创建。

## 离线包 / 在线安装

离线包目录：

    cd beecodeai-<buildId>
    ./install.sh

在线：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
    sudo bash /tmp/beecodeai-install.sh

可选 `--deployment`、`--port`、`--public-url`。安装器自动处理 Docker、镜像 load/pull、配置生成和 postgres → meilisearch → server 启动；Gitea 需要时再单独装。

## 目录与配置

- 部署根：`~/deploy/beecodeai-<deployment>/`
- `release/`：安装器资产，升级整体替换
- `config/deploy.env`：共享配置
- `config/components/<c>/<c>.env`：组件配置
- `config/components/<c>/compose.yaml`：渲染后的字面量，手工 `docker compose -f` 可直接用

## 升级 / 回滚

用新构建的 `install.sh` 重跑即升级；`config/` 和 named volume 保留。回滚用上一个离线包。数据库迁移不做自动降级，跨迁移回滚用备份恢复。

## 排障

| 现象 | 处理 |
| --- | --- |
| 端口占用 | 改 `config/deploy.env` 的 PORT，重跑安装器 |
| 地址不对 | 改 `config/deploy.env` 的 PUBLIC_URL，重跑安装器 |
| 镜像缺失 | 检查离线包 `images/<arch>/`，或在线检查 `IMAGE_REGISTRY` |
| `/dl` 404 | 检查镜像内 `/app/server-artifacts/<buildId>/metadata.json` 和 `BEECODEAI_SERVER_ARTIFACTS_DIR` |
