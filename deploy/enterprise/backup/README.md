# BeeCodeAI 企业版自动备份与恢复（宿主运维组件）

面向单机企业版部署（`beecodeai-<代号>`）的**数据库 + 附件 + 主密钥 + 配置**自动备份、完整性校验与恢复演练。
本组件只做**宿主机**上的备份/恢复/演练，不改 Server 代码；Server 只读消费状态目录（见下）。

## RPO / RTO（人话）

| 指标 | 含义 | 本方案 |
|---|---|---|
| **RPO** | 最多可能丢多久的数据 | 每日一次 → **最多丢 1 天** |
| **RTO** | 出事到系统恢复可用要多久 | **目标 ≤ 30 分钟**；实际耗时以恢复演练记录为准 |

- 备份越勤，RPO 越小，但占空间、耗时间越多。默认每日一次（凌晨低峰）。
- **RTO ≤ 30 分钟是目标值**；每次演练由 `beecodeai-backup restore-drill` 记录实际 `rtoMs`。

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

宿主目录 `/var/lib/beecodeai-backup/status`：

```text
status/
  enabled.json                    # 启用标记（install.py 写；备份命令不改）
  2026-10/
    20261006T120000Z-12345.json   # 一次运行一个文件（按文件名即时间排序）
```

- 状态文件字段（`schema=1`）：`kind`（backup/check/drill）、`runId`、`startedAt`、`finishedAt`、`durationMs`、`result`、`errorCode`、`deployment`、`dbDumpBytes`、`attachmentsBytes`、`repoTotalBytes`、`snapshotId`、`serverBuildId`；演练额外写 `rtoMs`；**不含任何密钥**。目录 0755 / 文件 0644。
- `enabled.json`（**顶层，不进月目录**）：`{"schema":1,"enabled":true,"deployment":"prod","since":"..."}`。**install.py 安装并 enable timer 时写入，`--disable`/`--uninstall` 删除；备份命令不生成、不改写它**。
- 三态：① 无 `enabled.json` → 未配置自动备份；② 有标记、无历史 → 已开启但未跑过；③ 有标记 + 最近记录 → 按 `result` 判断健康。
- 下游（Server RPC / Web / APP）只读该目录；枚举历史只读月目录，**不得把 `enabled.json` 当记录**。

## 安装 / 启停

```bash
# 需要 root
sudo ./install.py --prefix /opt/beecodeai/backup --deployment prod

# 停用（保留脚本与单元，删除启用标记）
sudo ./install.py --disable
# 卸载（删除脚本与单元，保留配置与状态）
sudo ./install.py --uninstall
```

安装后：程序在 `/opt/beecodeai/backup/bin/`（Python3 实现，仅标准库；宿主需 `python3` ≥ 3.8），配置 `/etc/beecodeai/backup.env`，systemd 单元：
- `beecodeai-backup.timer`（每日 02:00）
- `beecodeai-restore-drill.timer`（每周日 04:00：先 `restic check --read-data` 全量校验两个仓库，再恢复演练）

## 首次使用（一次性）

```bash
# 1) 装 restic（宿主机）
sudo apt-get install -y restic
# 2) 整盘重建 U 盘（ext4）+ 哨兵 + 固定挂载，见 §U 盘初始化
# 3) 安装组件（创建口令文件、启用定时器、写 enabled.json）
sudo ./install.py --enable --deployment prod
# 4) 按实际部署编辑 /etc/beecodeai/backup.env
# 5) 挂载 U 盘后初始化两个 restic 仓库
sudo mount /dev/disk/by-uuid/<uuid> /mnt/beecodeai-backup
sudo ./install.py --init-repos
sudo umount /mnt/beecodeai-backup
# 6) 首发备份
sudo systemctl start beecodeai-backup.service
```

> `/etc/beecodeai/restic-password`、`/etc/beecodeai/restic-key-password` 由 `install.py` 生成（0600），**必须另做离线副本**；丢失则仓库打不开。
>
> **演练不需要凭据**：`beecodeai-restore-drill.service` 只读 `backup.env`，不读取任何演练账号/令牌；恢复验证靠数据核对 + 隔离 Server 的公开健康检查。旧环境遗留的 `/etc/beecodeai/drill.env` 由运维在部署时手工删除。

## U 盘初始化（一次性）

一次性把 U 盘**整盘重建为 ext4** 并固定挂载；会清空该盘数据。

```bash
# 1) 确认设备（务必核对，写错会清空磁盘）
lsblk -o NAME,SIZE,MODEL,MOUNTPOINT
DEV=/dev/sdX
# 2) 整盘重建 ext4 + 卷标
sudo wipefs -a "$DEV"
sudo mkfs.ext4 -L beecodeai-backup "$DEV"
# 3) 取 UUID，写固定挂载（noauto,nofail：不插盘不影响开机）
UUID=$(sudo blkid -s UUID -o value "$DEV")
sudo mkdir -p /mnt/beecodeai-backup
echo "UUID=$UUID /mnt/beecodeai-backup ext4 defaults,noauto,nofail 0 2" | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
# 4) 挂载并放哨兵文件（备份脚本只认带哨兵的盘，防误挂）
sudo mount /dev/disk/by-uuid/$UUID /mnt/beecodeai-backup
sudo touch /mnt/beecodeai-backup/.beecodeai-backup-volume
sudo umount /mnt/beecodeai-backup
```

> 备份脚本按 `BEECODEAI_BACKUP_USB_BY_UUID` + 哨兵文件挂载；哨兵缺失即拒绝，避免挂错盘。

## 手动运行

```bash
sudo systemctl start beecodeai-backup.service
sudo /opt/beecodeai/backup/bin/beecodeai-backup backup --dry-run   # 预检 + 密钥扫描，不入库
sudo /opt/beecodeai/backup/bin/beecodeai-backup check
sudo /opt/beecodeai/backup/bin/beecodeai-backup restore-drill [--keep]
```

> `check` 不接受参数、`restore-drill` 只接受 `--keep`，多余参数会报错并以退出码 2 结束（不写状态）；`backup` 参数错误会写 `failure/config` 并以 1 退出。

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
4. 把实际恢复耗时写为状态字段 `rtoMs`；`--keep` 保留隔离资源用于排查。

## 失败与告警边界

- 备份/校验/演练失败时：命令**非 0 退出**、状态文件写 `result=failure` + `errorCode`、systemd 单元 failed；统一退出清理覆盖所有退出路径（含失败与信号），并保证卸载 U 盘、删除暂存、不残留挂载。
- **定时器重叠**（每日备份 / 每周校验+演练）由 flock 串行化，后到者写 `result=skipped` + `errorCode=locked` 并成功退出——跳过不是失败，不触发告警。
- **失败可见性靠 App 界面**：本组件只写状态目录，由 Server/APP 只读消费展示；宿主**不主动外发**通知（无 Webhook / 邮件 / dead-man 外发）。
- 排查：`journalctl -u beecodeai-backup.service`、`mountpoint -q /mnt/beecodeai-backup`、状态目录最近一条。

## 目录结构

```text
deploy/enterprise/backup/
  README.md
  install.py
  bin/beecodeai-backup
  bin/engine/{core,backup,restore,drill,check,audit,cli}.py
  config/backup.env.example
  systemd/{beecodeai-backup,beecodeai-restore-drill}.{service,timer}
  tests/backup-contract.test.mjs
```
