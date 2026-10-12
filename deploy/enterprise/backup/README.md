# BeeCodeAI 企业版自动备份与恢复（宿主运维组件）

面向单机企业版部署（`beecodeai-<代号>`）的**数据库 + 附件 + 主密钥 + 配置**自动备份、完整性校验与恢复演练。
本组件只做**宿主机**上的备份/恢复/演练，不改 Server 代码；Server 只读消费状态目录（见下）。

## RPO / RTO（人话）

| 指标 | 含义 | 本方案 |
|---|---|---|
| **RPO** | 最多可能丢多久的数据 | 每日一次 → **最多丢 1 天** |
| **RTO** | 出事到系统恢复可用要多久 | **目标 ≤ 30 分钟**；实际耗时以恢复演练记录为准 |

- 备份越勤，RPO 越小，但占空间、耗时间越多。默认每日一次（凌晨低峰）。
- **RTO ≤ 30 分钟是目标值**；每次演练由 `beecodeai-backup restore-drill` 记录实际 `recoveryDurationMs`。

## 为什么用逻辑备份（pg_dump），不用物理备份（pg_basebackup/WAL + PITR）

| 方案 | 能力 | 成本 |
|---|---|---|
| `pg_dump -Fc`（本方案） | 单库逻辑一致快照；跨版本恢复友好；单文件、易校验 | 恢复需 `pg_restore`；RPO 受备份频率限制 |
| `pg_basebackup` + WAL 归档 + PITR | 秒级 RPO、任意时间点恢复 | 需持续归档 WAL、额外磁盘与运维；恢复步骤复杂 |

- 本方案承诺 **RPO ≤ 24h**，`pg_dump` 足够且明显更简单（无 WAL 归档、无 PITR 维护）。
- 若未来要求 RPO < 1h 或 PITR，再评估物理备份；届时 WAL 归档与本组件并行。

## 备份内容与两个仓库

| 仓库 | 内容 | 口令文件 |
|---|---|---|
| **数据仓** `restic` | ① DB dump ② 附件卷快照 ③ `MANIFEST.json` | `/etc/beecodeai/restic-password`（0600） |
| **密钥仓** `restic-key` | `deploy.env`（含主密钥 `SECRET_KEY`、`DB_PASSWORD`、`MEILI_MASTER_KEY`、`BOOTSTRAP_CODE`） | `/etc/beecodeai/restic-key-password`（0600） |

- **数据仓不含任何密钥**；备份时用 `deploy.env` 的秘密值扫描暂存目录，命中即整轮失败。
- **暂存目录 0700 / 产物 0600**（`umask 077` + 显式 chmod）；每次运行结束（无论成败）删除暂存与源附件清单，避免明文 DB 数据常驻。
- **MANIFEST 记录每表行数**：演练用「恢复结果 ↔ MANIFEST」比对，**不与 live 库比对**（每日 02:00 备份到周日 04:00 演练最长隔 24h，期间任何写入都会让 live 比对误报 audit_failed）。备份时在 dump 前后各取一次行数，若变化则重试，保证 MANIFEST 与 dump 同一快照。
- **`docker-compose.yaml` 不进任何仓**：它由 `deploy.sh` 从 `deploy.env` 重生成且内联密钥。
- **恢复需两仓齐**：数据仓 + 密钥仓；主密钥丢失则密文不可恢复。
- 仓库用 restic 加密：**AES-256-CTR + Poly1305-AES**（口令经 scrypt 派生）。

## 备份密钥管理与合规边界

恢复需要**四样东西**：数据仓密文、数据仓口令、密钥仓密文、密钥仓口令（密钥仓里是 `deploy.env`，含主密钥 `SECRET_KEY` 等）。口令文件 0600 在宿主机。

| 场景 | 后果 | 对策 |
|---|---|---|
| **备份介质丢失 / 被盗**（主机未失守） | 只拿到密文、没有口令；restic 加密（AES-256-CTR + Poly1305-AES，口令 scrypt 派生）→ **不泄密** | 口令**离线托管**、与介质分开；介质不必长期在线；口令不进任何 restic 仓 |
| **主机失守**（能读 `/etc/beecodeai/` 与部署目录） | 密文 + 口令**同时在手** → 历史数据可解密；密钥仓的 `deploy.env` 也失守 | 属主机安全，超出本组件边界：整盘加密（防离线/冷启动物理拿盘）、最小权限与及时补丁、口令改用 `RESTIC_PASSWORD_COMMAND` 从 KMS / 外部密钥服务取（口令不落盘）、监控异常访问。**FDE 挡不住正在运行的被入侵主机** |
| **口令丢失** | 两个仓库永久打不开 → 备份**不可恢复**（比泄密更致命） | `install.py` 生成口令时就要求另做**离线副本**（异地/保险柜）；用 KMS 托管；把「口令恢复」写进 runbook |

合规边界一句话：**备份防的是介质损坏/误删/介质丢失；它不承诺防主机被入侵。** 介质丢失不泄密，主机失守则密文与口令一起失守，口令丢失则数据不可恢复——三者的责任与对策在部署文档里写清。

> 「整盘加密 / KMS / 最小权限」属宿主机部署层面，本组件不实现、只说明边界。

## 状态目录契约（供 Server / APP 只读消费）

宿主目录按部署隔离：`/var/lib/beecodeai-backup/status/{部署}`。

~~~text
status/{部署}/
  enabled.json                         启用标记（install.py 写）
  {YYYY-MM}/
    {runId}.jsonl                      一次运行一个文件，runId = 启动时刻-6位随机
~~~

- 每个 JSONL 文件是一行一个 JSON 对象的事件行：
  - `run_started`：`schema`、`event`、`deployment`、`kind`、`runId`、`occurredAt`。
  - `run_phase`：上述字段 + `phase`（backup：preflight / db_dump / attachments / manifest / data_repo / key_repo；check：data_check / key_check；drill：restore / audit / smoke）。
  - `run_finished`：上述字段 + `result`、`errorCode`、`errorMessage`（引擎写的中文错误说明，≤300 字符、不含密钥）、`durationMs`、`dbDumpBytes`、`attachmentsBytes`、`repoTotalBytes`、`dataSnapshotId`、`serverBuildId`；drill 另有 `recoveryDurationMs`。
- 写入规则：文件首次 append 时创建；每条一次 write + fsync，只追加、不重写；状态目录 0755、文件与 `enabled.json` 0644。长阶段每 5 分钟追加一次同 `phase` 的心跳。
- 进行中判定：最新一次运行没有 `run_finished`，且最后一条事件在 15 分钟内。超过即「上次未完成」。SIGTERM / SIGINT 会写 `run_finished`；只有 SIGKILL / OOM / 掉电留下没有结束行的文件。
- `enabled.json`：`{"schema":1,"enabled":true,"deployment":"prod","enabledAt":"..."}`。**install.py 安装并 enable 时写入，`--disable`/`--uninstall` 删除；备份命令不生成、不改写**。重复 `--enable`（如升级重跑）保留原 `enabledAt`，避免重置「从未成功」的宽限。
- 三态：① 无 `enabled.json` → 未配置自动备份；② 有标记、无历史 → 已开启但未跑过；③ 有标记 + 最近记录 → 按 `result` 判断健康。
- 下游只读该目录；枚举 `{YYYY-MM}/*.jsonl`，坏行 / 半行 / 未知 event / `schema` 不等于 1 的行跳过，没有合法 `run_started` 的文件跳过。

## 安装 / 启停（每个部署一套）

~~~bash
# 需要 root；默认前缀 /opt/beecodeai/backup-<部署>
sudo ./install.py --deployment prod

# 停用（保留脚本与单元，删除启用标记）
sudo ./install.py --disable --deployment prod
# 卸载（删除该部署的脚本与单元，保留配置与状态）
sudo ./install.py --uninstall --deployment prod
~~~

安装后（以 prod 为例）：
- 代码：`/opt/beecodeai/backup-prod/bin/`
- 配置：`/etc/beecodeai/backup-prod.env`
- 口令：`/etc/beecodeai/restic-prod-password`、`/etc/beecodeai/restic-prod-key-password`
- 状态：`/var/lib/beecodeai-backup/status/prod`
- 单元：`beecodeai-backup-prod.timer`（每日 02:00）、`beecodeai-restore-drill-prod.timer`（每周日 04:00：先 `restic check --read-data` 全量校验两个仓库，再恢复演练）

同一台宿主机可以安装多个部署（各自代码、配置、口令、仓库、状态、单元），互不影响；共享一块 USB 盘时用按盘的 flock 串行，一个部署卸载不会撞上另一个部署。

## 首次使用（一次性）

~~~bash
# 1) 装 restic（宿主机）
sudo apt-get install -y restic
# 2) 安装组件（创建口令文件、启用定时器、写 enabled.json）
sudo ./install.py --enable --deployment prod
# 3) 按实际部署编辑 /etc/beecodeai/backup-prod.env
# 4) 插上交付出厂 U 盘，一条命令初始化两个 restic 仓库（自动挂载/校验哨兵/卸载）
sudo ./install.py --init-repos --deployment prod
# 5) 首发备份
sudo systemctl start beecodeai-backup-prod.service
~~~

> `/etc/beecodeai/restic-prod-password`、`/etc/beecodeai/restic-prod-key-password` 由 `install.py` 生成（0600），**必须另做离线副本**；丢失则仓库打不开。
>
> **演练不需要凭据**：`beecodeai-restore-drill-prod.service` 只读 `backup-prod.env`，不读取任何演练账号/令牌；恢复验证靠数据核对 + 隔离 Server 的公开健康检查。

## 备份/数据卷（由装机 U 盘预置）

交付出厂 U 盘由 `deploy/provision/make-usb.sh` 制作，备份/数据卷是其中的**分区 ③**：
卷标固定 `beecodeai-backup`（ext4），根目录带哨兵 `.beecodeai-backup-volume`。
插上盘即可被识别，**不需要现场分区、格式化、写 fstab 或查 UUID**。

- 卷标固定，所有同款盘通用；备份配置用 `/dev/disk/by-label/beecodeai-backup`，不绑定单块盘的 UUID。
- 哨兵是身份标记：只有带哨兵的卷才会被 `Usb.mount()` 挂载，避免误挂普通盘。
- 两个 restic 仓建在该卷的 `<部署代号>/restic` 与 `<部署代号>/restic-key`（`install.py --init-repos` 创建，自动挂载/卸载）。
- 卷上空间可自由存放数据；装机后也可删除 `packages/` 里的安装包释放空间。

> 备份脚本按 `BEECODEAI_BACKUP_USB_DEVICE`（默认 `/dev/disk/by-label/beecodeai-backup`）+ 哨兵文件挂载；哨兵缺失即拒绝，避免挂错盘。
> 两个 restic 口令文件（`/etc/beecodeai/restic-<代号>-password`、`restic-<代号>-key-password`，0600）仍必须**离线另存**，丢失则备份不可恢复。
> 从旧版升级（曾按单盘 UUID 配置）：`install.py --enable` **不会覆盖已有配置**，需手动把 `BEECODEAI_BACKUP_USB_BY_UUID=<uuid>` 改为 `BEECODEAI_BACKUP_USB_DEVICE=/dev/disk/by-label/beecodeai-backup`。

## 手动运行

~~~bash
sudo systemctl start beecodeai-backup-prod.service
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /opt/beecodeai/backup-prod/bin/beecodeai-backup backup --dry-run
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /opt/beecodeai/backup-prod/bin/beecodeai-backup check
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /opt/beecodeai/backup-prod/bin/beecodeai-backup restore-drill [--keep]
~~~

> `--dry-run` 不写状态文件；`check` 不接受参数、`restore-drill` 只接受 `--keep`，多余参数会报错并以退出码 2 结束（不写状态）；`backup` 参数错误会写 `failure/config` 并以 1 退出。

## 恢复手册

灾难恢复（新机/异地）前提：**同 buildId 的离线包**（镜像是 `docker load` 自包内 `server.docker`，备份不含镜像）、**数据仓 + 密钥仓**。

```bash
# 1) 准备配置与口令文件（restic-password / restic-key-password / backup.env）
# 2) 挂载 U 盘并确认哨兵 .beecodeai-backup-volume
# 3) 隔离恢复到独立代号（不得沿用 prod）
sudo /opt/beecodeai/backup/bin/beecodeai-backup restore --deployment drill \
                --data-dir /var/lib/beecodeai-backup/restore-drill \
                --target-port 19630 --data-snapshot latest --key-snapshot latest
```

- 必须用**独立部署代号 / data-dir**（容器/卷/网络名固定 `beecodeai-<代号>-*`，沿用 `prod` 会冲突）。
- 启动前把密钥仓恢复出的**原始 `deploy.env`** 放进目标 `$DATA_DIR/deploy.env`，恢复流程据此复用原 `SECRET_KEY`；否则新密钥会让 `computerToken` 等 canary 深解失败、Server 不 healthy。
- 恢复 Server **不回滚 migration**；需要数据回退按本备份恢复。

## 恢复演练校验（每周日）

1. 从数据仓 + 密钥仓恢复 latest 到隔离代号（独立容器/卷/网络/端口，绝不沿用 `prod`）。
2. `beecodeai-backup audit` 校验：dump sha256 ↔ MANIFEST、附件文件数/字节 ↔ MANIFEST、**逐表行数（恢复 ↔ MANIFEST）**；与 live 库无关。
3. 起隔离 Server → `POST /api/server/health`（公开健康检查；演练不依赖任何账号）。
4. 把实际恢复耗时写为状态字段 `recoveryDurationMs`；`--keep` 保留隔离资源用于排查。

## 失败与告警边界

- 备份/校验/演练失败时：命令**非 0 退出**、状态文件写 `result=failure` + `errorCode`、systemd 单元 failed；统一退出清理覆盖所有退出路径（含失败与信号），并保证卸载 U 盘、删除暂存、不残留挂载。
- **定时器重叠**：同一部署的任务由该部署的 flock 串行化，后到者写 `result=skipped` + `errorCode=locked` 并成功退出（跳过不是失败、不触发告警）；同一块 USB 盘由按盘的 flock 串行，避免一个部署卸载时撞上另一个部署。
- **失败可见性靠 App 界面**：本组件只写状态目录，由 Server/APP 只读消费展示；宿主**不主动外发**通知（无 Webhook / 邮件 / dead-man 外发）。
- 排查：`journalctl -u beecodeai-backup.service`、`mountpoint -q /mnt/beecodeai-backup`、状态目录最近一条。

## 目录结构

~~~text
deploy/enterprise/backup/
  README.md
  install.py
  bin/beecodeai-backup
  bin/engine/{core,backup,restore,drill,check,audit,cli}.py
  config/backup.env.example           含 __DEPLOYMENT__ / __PREFIX__ 占位符
  systemd/{beecodeai-backup,beecodeai-restore-drill}.{service,timer}   安装时按部署渲染
  tests/backup-contract.test.mjs
~~~
