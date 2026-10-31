# BeeCodeAI 部署包

## 安装

离线（包目录内）：

    cd beecodeai-<buildId>
    ./install.sh

在线（先落盘，再执行；不支持 curl | sh）：

    curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh
    sudo bash /tmp/beecodeai-install.sh

可选参数：

    --deployment <代号>   默认用本包构建代号；传了换部署根
    --port <端口>         默认 9630
    --public-url <URL>    不传自动探测
    --help

部署根：~/deploy/beecodeai-<deployment>/
- release/  安装器展开的资产，升级整体替换
- config/   deploy.env、组件 env、组件输出、备份状态

默认安装 postgres、meilisearch、server；不安装 Gitea 和 runner。

## 组件运维

    cd ~/deploy/beecodeai-<deployment>/config/components/server
    sudo docker compose ps
    sudo docker compose logs -f
    sudo docker compose down

## Gitea / runner

需要 Gitea 时：

1. sudo ~/deploy/beecodeai-<deployment>/release/components/gitea/install.sh
2. 重跑 sudo ~/deploy/beecodeai-<deployment>/release/install.sh
3. 在专用 VM 上安装 runner：
   sudo ./components/gitea-runner/install.sh --images-dir <离线包 images/<arch>>

## 升级

用新构建的 install.sh 重跑。config/ 保留，release/ 整体替换。
回滚用上一个离线包；跨数据库迁移的回滚必须用备份恢复。

## 备份

    sudo python3 ~/deploy/beecodeai-<deployment>/release/backup/install.py       --deployment <deployment> --deploy-root ~/deploy/beecodeai-<deployment>

恢复前先 docker load 同 buildId 的 server 镜像。

## 清理旧镜像

    sudo ~/deploy/beecodeai-<deployment>/release/cleanup-server-images.sh

默认保留最近 3 个 beecodeai-server 镜像。

## 从旧部署迁移

旧布局（包根 deploy.env、data/、data/gitea、server-artifacts/）不自动迁移。
按 docs/deployment-runbook.md 的迁移一节手工处理：先停容器，迁 config 和
Gitea 数据卷，再用新包安装。旧目录确认无用后删除。
