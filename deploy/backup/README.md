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
| 接入器状态 | `DATA_ROOT` 的 DB 与配置（排除 `bin/`、`tasks/`、`session-stores/`、`logs/`、`.cache/`） |

然后 `restic forget --group-by host,tags --keep-daily 7 --keep-weekly 4 --prune`，写一份 `latest.json`，可选地把仓镜像到网盘。

快照前先跑一次 `restic unlock`：restic 进程被杀（超时、重启、人工中断）会留下锁，之后的 `forget/prune`（要独占锁）会每夜失败、云端镜像也一起停；`unlock` 只清本机已死进程的锁。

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

- `ATTACHMENTS_DIR` 是**宿主路径**（`docker inspect <server 容器> --format '{{range .Mounts}}{{if eq .Destination "/var/lib/beecodeai-server/attachments"}}{{.Source}}{{end}}{{end}}'`），不是容器内路径。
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

装好 service 与 timer 两个文件后：

    sudo systemctl daemon-reload
    sudo systemctl enable --now beecodeai-backup-prod.timer

`Persistent=true` 让机器在 02:00 关机时，开机后补跑一次。手动跑一次：

    sudo systemctl start beecodeai-backup-prod.service
    sudo journalctl -u beecodeai-backup-prod -n 50 --no-pager
    sudo cat /var/lib/beecodeai-backup/status/prod/latest.json

## 同步到移动云盘

异地只有一个目标：移动云盘，用 cloud139 的**一条命令** `sync --verify` 完成——列目录 → 差集 → 只传缺的 → 校验 → 安全替换/删除都在命令内部，备份脚本只调用一次。云端是**标准 restic 仓**，可以直接 `restic -r` 打开或恢复。

先装好 CLI、登录一次，配置放 `/etc/beecodeai/cloud139/cloud139rc.toml`（目录 0700、文件 0600）。**必须以 root 运行**——普通用户读不到 0600 的配置，会报「配置文件未找到」（其实是权限不足）。

> 校验用服务端返回的哈希（API 字段 `contentHash`，`sync --verify` 进程内读取，不依赖 `ls` 输出；上游 v2.3.0 起 `ls -o json` 也会透出 `content_hash`）。构建来源（fork 分支、commit）与 sha256 记在 `/usr/local/libexec/beecodeai-backup/cloud139.build`，验收时用它核对「跑的到底是哪一版」；本文不写死具体 commit，避免随升级漂移。

每夜（`02:00`）在快照与 `prune` 之后只调用一次：

    cloud139 -c <配置> sync -r --verify --json --delete <本地仓> cloud:<CLOUD139_ROOT>

`--verify` 固定串行：不指定 `-j` 即按 1（并发写同一父目录会因翻页漂移漏对象）。请求级重试在命令内部，按步骤分档：同步读请求（列目录、下载、路径解析、远端哈希）最多重试 4 次（2/4/8/16 秒，部分目录解析为 2 次、1 秒）；上传的取分片地址、完成上传最多重试 4 次（2/4/8/16 秒）；分片上传最多重试 1 次（间隔 2 秒），分片连续 90 秒没有进展的停滞不重试；创建上传和改名回收不重试，失败后由下一轮同步收敛。云侧返回 `04000015`（系统服务调用超时）时按可重试处理。

命令内部：一次递归扫描云端（扫描拿到的 fileId 直接复用到执行阶段）→ 与本地仓求差集 → 只传缺的对象 → 已存在对象用 `size` + 内容哈希（服务端 `contentHash`）校验、新上传对象上传后当场复核 → 不一致走安全替换（新内容传到同目录临时名 → 校验 → 删旧 → 改名）→ 输出 JSON。

规则只看文件名，与具体产品无关：

| 文件名 | 判定 | 动作 |
| --- | --- | --- |
| 64 位十六进制 | 内容寻址对象：名字即内容 sha256 | 远端不一致 = 损坏 → 安全替换 |
| 其它 | 普通文件（如 `config`） | 同名但内容不同、或远端缺哈希 → 重新上传（无法比对内容） |

- **默认只增不删**：远端多出来的对象（本地 `prune` 掉的）不动。带 `--verify --delete` 时才把远端收敛到本地——先补齐、再校验，**全部通过才删**；源目录没有文件且带该组合 → exit 2、一个都不删。不带 `--verify` 的 `--delete` 保持旧的并发删除行为。
- **缺内容哈希**：内容寻址对象计入 `hashMissing`、不失败；普通文件先判为不一致并重新上传，上传后复核仍拿不到哈希时按 size 放行（无法比对内容，平台降级）。
- **退出码**：0 成功 / 1 有对象失败（JSON 的 `failures` 带路径与原因）/ 2 参数或配置错误。
- `--verify` 必须串行：不指定 `-j` 时按 1，显式 `-j>1` → exit 2。

中断上传会在云端留下 `.cloud139-upload-*` 临时副本。下一轮 `sync --verify --delete` 会把它当多余文件回收（移入回收站，配额在回收站清理后释放）；`.cloud139-backup-*` 是替换前的旧内容备份，始终保留。

**为什么不用 `mirror`**：mirror 是这套能力的早期实现，`sync --verify` 已把校验、安全替换、删除闸门、JSON 契约并进同一条命令；mirror 已退场——[PR #9](https://github.com/Cnotech/cloud139/pull/9) 关闭，fork 的 `feat/mirror` 与镜像构建分支已删除，当前构建不含 mirror。旧稿说「sync 每次重新列全部目录（实测 415 秒）」是错误归因：415 秒是首轮整轮（上传带宽 + 建目录 + 分页失败），纯扫描约 60 秒；演练的 463 秒慢在逐文件路径解析，已由「执行阶段复用扫描 fileId」修掉。

状态：备份的 `latest.json` 写到 `CLOUD139_ROOT` 的父目录（先 `rm || true` 再 `upload`，避免同名冲突），字段见 `backup.sh` 的 `write_status`：`result`/`phase`/`message`/`snapshotId`，以及 `remote`（本轮 `sync --verify` 的结果）。演练的 `latest-drill.json` 只落本地，不上传。

单文件 `upload`/`rm` 在 CLI 里没有请求级重试（`sync` 的列目录、下载和上传路径有），一次连接超时就会失败，所以脚本自己重试 3 次（间隔 10s、30s）。仍失败时把云端返回的原文写进 journal（`状态文件上传失败（第 N/3 次…）`、`状态文件上传放弃…`），**不改 `result`、不中断整轮**：备份本体与云端 restic 仓已经完成，每日检查比对云端哈希会发现这份副本落后，查原因看 journal。

sync 过程日志：`$STAGE_DIR/sync.json`（stdout 的单行 JSON）与 `$STAGE_DIR/sync.err`（stderr：阶段 step、逐对象结果、重试与错误）在整轮结束后**保留**，直到下一次运行开始时随 `$STAGE_DIR` 一起清空。所以跑完可以立即查看上一轮；需要跨轮对比时自行拷贝。其余临时文件（DB dump 等）仍在结束时删除。

token 续期内置在 CLI 里，**不需要 cron，也不做额外预检**：连续 30 天不调用才会过期；真过期时 `sync` 报错、整轮写 `failure`，看日志重新登录即可。

## 每周恢复演练

`/etc/systemd/system/beecodeai-backup-<部署>-drill.service`：

    [Unit]
    Description=BeecodeAI restore drill (<部署>)

    [Service]
    Type=oneshot
    ExecStart=/usr/local/libexec/beecodeai-backup/backup.sh --config /etc/beecodeai/backup/<部署>.env --restore-drill
    Nice=10
    IOSchedulingClass=idle
    # 必须在下一次 02:00 备份前结束：卡住就杀掉并按失败记录，否则会一直占着锁
    TimeoutStartSec=1h

`/etc/systemd/system/beecodeai-backup-<部署>-drill.timer`（每周日 03:00，避开 02:00 备份窗口）：

    [Unit]
    Description=Weekly BeecodeAI restore drill (<部署>)

    [Timer]
    OnCalendar=Sun *-*-* 03:00:00
    # 不补跑：开机补跑会和 02:00 备份抢同一把锁，备份会直接跳过
    Persistent=false

    [Install]
    WantedBy=timers.target

先写 service、再写 timer，装好后：

    sudo systemctl daemon-reload
    sudo systemctl enable --now beecodeai-backup-<部署>-drill.timer

演练只做三件事：

1. 从云端整仓下载（失败只整轮重试 1 次作兜底；断连的请求级重试由 CLI 负责，重跑安全、sync 按大小比差异）；
2. restic snapshots 能列出快照，restore latest 成功——**能恢复就说明仓完整可读**；
3. 抽查 dump：`server-db.dump` 必查；PostgreSQL 模式再查 `gitea-db.dump`（SQLite 模式不生成），都存在且非空（不在宿主机跑 pg_restore：宿主机版本比容器里的 PostgreSQL 旧，读不了新格式，会误报）。

不跑 check --read-data，也不再比文件数/期望值：那些既证明不了内容对，还会因为 sync -n 偶发失败而误报。

状态：演练写 `STATUS_DIR/latest-drill.json`（`mode=drill`，含 `snapshotId` 与恢复出的两个 dump 大小），**不覆盖备份的 `latest.json`**，也不上传云端——云端仓能不能读，演练本身就是结论。成功后删掉下载副本与恢复产物、只留 `DRILL_DIR/drill.log`（cloud139 的同步输出，其余日志进 journal）；失败保留现场供排查，下一轮开始会重建。演练失败的发现方式是每日备份检查：它读 `latest-drill.json`，`result` 不是 `success` 或 `finishedAt` 超过 8 天就报原始错误。

临时目录 DRILL_DIR 需要约**两个仓大小**的空闲空间（下载副本 + 恢复产物，当前约 8 GB）。

U 盘：用 restic 的第二个仓更省事，不必上传整个目录：

    restic --repo /media/usb/restic-backup --password-file /etc/beecodeai/backup/restic-password \
      copy --repo /var/lib/beecodeai-backup/prod/restic

## 恢复

restic 快照里存的是绝对路径，先整仓恢复到临时目录：

    restic --repo /var/lib/beecodeai-backup/prod/restic \
      --password-file /etc/beecodeai/backup/restic-password snapshots
    restic ... restore latest --target /tmp/restore

得到 `/tmp/restore/home/ubuntu/...` 与 `/tmp/restore/var/lib/beecodeai-backup/stage/prod/server-db.dump` 这样的结构。

1. 数据库：建空库，再 `pg_restore`。

       docker exec beecodeai-postgres-<部署代号> createdb -U postgres restored
       docker exec -i beecodeai-postgres-<部署代号> pg_restore -U postgres -d restored --clean --if-exists \
         < /tmp/restore/var/lib/beecodeai-backup/stage/prod/server-db.dump

   恢复演练或就地恢复前先停 Server，避免两边同时写。
2. 附件：把恢复出来的 `_data` 目录放回命名卷的宿主路径，`chown` 成容器用户的 uid/gid。
3. 配置：`compose.yaml` 与 `config/*.env` 放回 `DEPLOY_ROOT`，`chmod 600 config/*.env`。
4. Gitea：**`/data` 与 `gitea-db.dump` 必须是同一个快照**。`secret` 表等字段用 `app.ini` 里的 `SECRET_KEY` 加密；只恢复数据库、配另一份或旧的 `app.ini`，Gitea 能起来但 Actions secrets 解不开，逐表行数也发现不了。恢复后先看 `/api/healthz`，再读一次 secret 列表或用 secret 跑一个 workflow。
5. 接入器：`DATA_ROOT` 的 DB 与配置放回原路径，重启接入器。

演练建议：在隔离环境（独立端口、独立数据目录、独立库）恢复一次，记录耗时并核对关键表行数、附件文件数、`git fsck`；不要在生产目录上试。

## 边界

- RPO 最多丢一天；RTO 取决于仓体积与下载带宽（4–5 GB 仓 + 4 GB 附件，按 30 分钟估，实测为准）。
- Gitea 每次备份停机约 5–30 秒（02:00 执行）。脚本用 `trap` 保证失败也把容器拉起来；上一次被强杀留下的停机状态，下次运行会先启动。
- 云端只增不减：`prune` 删掉的本地包文件在云端仍在，空间随时间增长。
- `latest.json`（备份）与 `latest-drill.json`（演练）的 `finishedAt`、`result` 是给外部检查用的；每天的检查读前者，演练结果读后者，不要改格式。云端镜像（`sync`）失败时 `result` 直接是 `failure`；状态文件上传失败只记 journal，不改 `result`。
