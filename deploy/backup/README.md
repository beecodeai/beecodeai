# 备份参考脚本

这不是产品功能。产品里没有「备份」入口，安装器也不安装备份组件；这里只有一份可以直接用的脚本和一份手册，用户（或他的 AI）按自己的环境改配置、决定存到哪里。

为什么这么设计：备份的介质和策略因人而异——U 盘、阿里云盘、另一台机器、不同加密方式——很难通用化；产品化一套只会把每种环境的差异都变成代码分支。

## 它做什么

一次运行 = 一个 restic 快照，包含：

| 内容 | 来源 |
| --- | --- |
| Server 数据库 | `pg_dump -Fc` 自 `PG_CONTAINER` 的 `PG_DATABASE` |
| 附件 | `ATTACHMENTS_DIR`（命名卷的宿主路径） |
| 部署配置 | `DEPLOY_ROOT/compose.yaml`、`DEPLOY_ROOT/config/`（含数据库口令与主密钥） |
| Gitea | 停容器约 5–30 秒，`/data` 一致快照 + `pg_dump` Gitea 库（SQLite 时 `/data` 已含库） |
| 守护进程状态 | `DATA_ROOT` 的 DB 与配置（排除 `bin/`、`tasks/`、`logs/`） |

然后 `restic forget --group-by host,tags --keep-daily 7 --keep-weekly 4 --prune`，写一份 `latest.json`，可选地把仓镜像到网盘。

两个容易踩的坑（都源于 restic 默认按 `host,paths` 分组）：

- **dump 必须放固定路径**（默认 `/var/lib/beecodeai-backup/stage/<部署>`，可用 `STAGE_DIR` 改）。用 `mktemp` 每次换路径，就没有父快照，每次全量读全部附件。
- **`forget` 要显式 `--group-by host,tags`**。路径一变，每个快照就自成一组，`--keep-daily` 变成「每组留 1」，等于不删。

不备：Meilisearch 索引（可重建）、server 镜像、Gitea 的 `log/tmp/indexers/queues/actions_log/repo-archive`（可重建或纯日志）。

## 前置

- `restic`（0.16+）、`docker`、`jq`、`curl`
- 以 root 运行（要读 `config/*.env`、Gitea 的 `/data`、docker）

## 配置

    sudo install -m 755 backup.sh /usr/local/libexec/beecodeai-backup/backup.sh
    sudo install -m 600 backup.env.example /etc/beecodeai/backup/prod.env
    sudo editor /etc/beecodeai/backup/prod.env

字段含义都在 `backup.env.example` 里逐条注释。几个容易错的地方：

- `ATTACHMENTS_DIR` 是**宿主路径**（`docker inspect <server 容器> --format '{{range .Mounts}}{{.Source}}{{end}}'`），不是容器内路径。
- `GITEA_DATA_DIR` 是 Gitea 容器 `/data` 的宿主路径，`app.ini` 在 `<GITEA_DATA_DIR>/gitea/conf/app.ini`。
- `GITEA_DB_NAME` / `GITEA_DB_USER`：Gitea 用 SQLite 时留空，切到 PostgreSQL 后填库名与角色。脚本会读 `app.ini` 的 `DB_TYPE` 做双向校验——`postgres` 必须非空、`sqlite3` 必须为空，不一致**整轮失败**，避免静默漏库或 dump 一个已不用的库。
- `RESTIC_PASSWORD_FILE` 的口令是唯一能打开仓的钥匙：**口令丢失 = 备份永久打不开**。生成后离线另存一份。

生成口令并初始化仓（只做一次）：

    sudo mkdir -p /etc/beecodeai/backup
    openssl rand -base64 32 | sudo tee /etc/beecodeai/backup/restic-password >/dev/null
    sudo chmod 600 /etc/beecodeai/backup/restic-password
    sudo /usr/local/libexec/beecodeai-backup/backup.sh --config /etc/beecodeai/backup/prod.env --init

## 定时

`/etc/systemd/system/beecodeai-backup-prod.service`：

    [Unit]
    Description=BeecodeAI backup (prod)
    After=docker.service
    Wants=docker.service

    [Service]
    Type=oneshot
    ExecStart=/usr/local/libexec/beecodeai-backup/backup.sh --config /etc/beecodeai/backup/prod.env
    Nice=10
    IOSchedulingClass=idle

`/etc/systemd/system/beecodeai-backup-prod.timer`：

    [Unit]
    Description=Daily BeecodeAI backup (prod)

    [Timer]
    OnCalendar=*-*-* 02:00:00
    Persistent=true

    [Install]
    WantedBy=timers.target

    sudo systemctl daemon-reload
    sudo systemctl enable --now beecodeai-backup-prod.timer

`Persistent=true` 让机器在 02:00 关机时，开机后补跑一次。手动跑一次：

    sudo systemctl start beecodeai-backup-prod.service
    sudo journalctl -u beecodeai-backup-prod -n 50 --no-pager
    sudo cat /var/lib/beecodeai-backup/status/prod/latest.json

## 存到别处

脚本只负责本地仓，异地靠 `UPLOAD_REPO_CMD` / `UPLOAD_STATUS_CMD` 两个钩子（`bash -c` 执行，可用 `BACKUP_REPOSITORY`、`BACKUP_STATUS_FILE`、`BACKUP_DEPLOYMENT`）。例子：

阿里云盘（`aliyunpan`，先 `sudo aliyunpan login`）：

    UPLOAD_REPO_CMD='aliyunpan upload --skip -bs 1024 --timeout 300 --np "$BACKUP_REPOSITORY" /beecodeai-backup/prod'
    UPLOAD_STATUS_CMD='aliyunpan upload -ow -bs 1024 --timeout 300 --np "$BACKUP_STATUS_FILE" /beecodeai-backup/prod'

仓用 `--skip`、状态文件用 `-ow`：restic 的包文件名是内容哈希，同名即同内容，跳过没问题；`latest.json` 每次都变，用 `--skip` 会让云端永远停在第一次的状态。

同一个仓只从一台机器上传：`aliyunpan` 的 `--skip` 依赖它本机配置目录里的上传状态（`aliyunpan_uploading.json`）。换一台机器上传同一个镜像，新机器不知道旧机器传过什么，会去重传已存在的文件并报 `file_id cannot be found` / `PartAlreadyExist`。迁移上传机器时，把旧机器的整个配置目录一起带过去。上行慢的线路加 `-bs 1024`（1 MiB 分片）和 `--timeout 300`：默认 10 MiB 分片在 4 Mbps 上行要 20 秒以上，容易被请求超时打断。

U 盘：用 restic 的第二个仓更省事，不必上传整个目录：

    restic --repo /media/usb/restic-backup --password-file /etc/beecodeai/backup/restic-password \
      copy --repo /var/lib/beecodeai-backup/prod/restic

另一台机器（rsync 增量同步仓目录；`--delete` 要谨慎，restic prune 会删本地包文件）：

    UPLOAD_REPO_CMD='rsync -a --delete "$BACKUP_REPOSITORY/" backup@other-host:/srv/beecodeai-backup/prod/'

## 恢复

restic 快照里存的是绝对路径，先整仓恢复到临时目录：

    restic --repo /var/lib/beecodeai-backup/prod/restic \
      --password-file /etc/beecodeai/backup/restic-password snapshots
    restic ... restore latest --target /tmp/restore

得到 `/tmp/restore/home/ubuntu/...` 与 `/tmp/restore/var/lib/beecodeai-backup/stage/prod/server-db.dump` 这样的结构。

1. 数据库：建空库，再 `pg_restore`。

       docker exec pg17prod createdb -U postgres restored
       docker exec -i pg17prod pg_restore -U postgres -d restored --clean --if-exists \
         < /tmp/restore/var/lib/beecodeai-backup/stage/prod/server-db.dump

   恢复演练或就地恢复前先停 Server，避免两边同时写。
2. 附件：把恢复出来的 `_data` 目录放回命名卷的宿主路径，`chown` 成容器用户的 uid/gid。
3. 配置：`compose.yaml` 与 `config/*.env` 放回 `DEPLOY_ROOT`，`chmod 600 config/*.env`。
4. Gitea：**`/data` 与 `gitea-db.dump` 必须是同一个快照**。`secret` 表等字段用 `app.ini` 里的 `SECRET_KEY` 加密；只恢复数据库、配另一份或旧的 `app.ini`，Gitea 能起来但 Actions secrets 解不开，逐表行数也发现不了。恢复后先看 `/api/healthz`，再读一次 secret 列表或用 secret 跑一个 workflow。
5. 守护进程：`DATA_ROOT` 的 DB 与配置放回原路径，重启守护进程。

演练建议：在隔离环境（独立端口、独立数据目录、独立库）恢复一次，记录耗时并核对关键表行数、附件文件数、`git fsck`；不要在生产目录上试。

## 边界

- RPO 最多丢一天；RTO 取决于仓体积与下载带宽（4–5 GB 仓 + 4 GB 附件，按 30 分钟估，实测为准）。
- Gitea 每次备份停机约 5–30 秒（02:00 执行）。脚本用 `trap` 保证失败也把容器拉起来；上一次被强杀留下的停机状态，下次运行会先启动。
- 云盘镜像只增不减：`prune` 删掉的本地包文件在远端仍在，空间随保留策略缓慢增长，用 `aliyunpan quota` 盯着。
- `latest.json` 的 `finishedAt`、`result`、`upload` 是给外部检查用的；每天的检查任务读它，不要改格式。
