# BeeCodeAI 自动备份与恢复（宿主运维组件）

面向单机部署（`beecodeai-<代号>`）的**数据库 + 附件 + 部署密钥 + Gitea** 自动备份、完整性校验与恢复演练。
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

## 备份内容（一个 restic 仓）

| 内容 | 说明 |
|---|---|
| `db.dump` | Server 数据库（`pg_dump -Fc`） |
| `attachments/` | Server 附件卷快照 |
| `deploy.env` | BeeCodeAI 部署密钥（`SECRET_KEY`、`DB_PASSWORD`、`MEILI_MASTER_KEY`、`BOOTSTRAP_CODE`、Gitea 密钥等） |
| `gitea/git/repositories/**` | Gitea git 仓库（代码真源） |
| `gitea-db.dump` | Gitea PostgreSQL 数据库（用户、仓库行、PR、令牌等） |
| `gitea-etc/` | `app.ini`、`jwt/private.pem`、`ssh/` 主机密钥、`admin-password` |
| `MANIFEST.json` | 上述内容的字节、sha256、每表行数、Gitea 版本信息 |

- **一个仓、一个口令、一套保留策略**：Server 数据、`deploy.env` 与 Gitea 数据在同一次 restic 快照里，恢复只需一个仓。
- **仓内含密钥**：`deploy.env`、Gitea `app.ini`、Gitea DB dump（含 OIDC `ClientSecret`）都在仓里；restic 口令是唯一秘密（保护边界见下）。
- **不备**：Gitea 的 attachments / packages / LFS（艺爪编程不把它们作为子系统数据使用）、Gitea 服务令牌与 runner 注册令牌（恢复后在「系统管理 → Git 配置」或 Gitea 侧重建）、indexers / sessions / queues / log（可重建），以及 `git/.ssh/authorized_keys`（恢复后 `gitea admin regenerate keys` 重建）。VM 上的 runner 数据（`Gitea named volume-runner-<DEPLOYMENT>`）不在 Server 备份里，重装后重新注册。
- Gitea 只备份本部署的 Gitea 数据；Gitea 使用外部 PostgreSQL 时，其数据库由客户 DBA 备份，不在本组件范围。
- **暂存目录 0700；DB dump / deploy.env / 附件 / 实例文件 0600；Gitea 仓库用 `cp -a` 保留原权限位**（`umask 077` + 显式 chmod）；每次运行结束（无论成败）删除暂存与源附件清单，避免明文数据常驻。
- **MANIFEST 记录每表行数**：演练用「恢复结果 ↔ MANIFEST」比对，**不与 live 库比对**（每日 02:00 备份到周日 04:00 演练最长隔 24h，期间任何写入都会让 live 比对误报 audit_failed）。备份时在 dump 前后各取一次行数，若变化则重试，保证 MANIFEST 与 dump 同一快照。
- **`deploy.env` 不进代码库**：它内联 DB / Meilisearch / 凭据加密密钥。安装器生成的 `compose.yaml` 同样内联这些值，只在部署机本地保存（0600），不进代码库。
- **`config/server.env` 不在备份范围**：它是 `--only-server` 的外部 PostgreSQL / Meilisearch / Gitea 连接信息，而本组件只支持默认装法（本机 PostgreSQL 容器），两者不会同时使用。
- 仓库用 restic 加密：**AES-256-CTR + Poly1305-AES**（口令经 scrypt 派生）。

## 备份密钥管理与合规边界

恢复需要**两样东西**：restic 仓密文 + restic 口令。口令文件 0600 在宿主机。

| 场景 | 后果 | 对策 |
|---|---|---|
| **备份介质丢失 / 被盗**（主机未失守） | 只拿到密文、没有口令；restic 加密（AES-256-CTR + Poly1305-AES，口令 scrypt 派生）→ **不泄密** | 口令**离线托管**、与介质分开；介质不必长期在线；口令不进任何 restic 仓 |
| **主机失守**（能读 `/etc/beecodeai/` 与部署目录） | 密文 + 口令**同时在手** → 历史数据可解密；仓内的 `deploy.env` 与 Gitea 密钥也失守 | 属主机安全，超出本组件边界：整盘加密（防离线/冷启动物理拿盘）、最小权限与及时补丁、口令改用 `RESTIC_PASSWORD_COMMAND` 从 KMS / 外部密钥服务取（口令不落盘）、监控异常访问。**FDE 挡不住正在运行的被入侵主机** |
| **口令丢失** | 仓库永久打不开 → 备份**不可恢复**（比泄密更致命） | `install.py` 生成口令时就要求另做**离线副本**（异地/保险柜）；用 KMS 托管；把「口令恢复」写进 runbook |

合规边界一句话：**备份防的是介质损坏/误删/介质丢失；它不承诺防主机被入侵。** 介质丢失不泄密，主机失守则密文与口令一起失守，口令丢失则数据不可恢复——三者的责任与对策在部署文档里写清。

> 「整盘加密 / KMS / 最小权限」属宿主机部署层面，本组件不实现、只说明边界。

## Gitea 备份：停机一致快照

Gitea 的 git 仓库、数据库与 `app.ini` 必须在同一时点一致，官方要求备份时停实例。本组件：

1. **选容器**：`BEECODEAI_BACKUP_GITEA_CONTAINER` 显式非空优先。新装法不再有 `config/components/gitea/gitea.output.env`，**必须显式设这个变量**，否则不备 Gitea（MANIFEST 写 `present=false`）。选定后容器不存在 → 整轮失败 `gitea_missing`，不静默跳过。
2. **停机窗口只包 Gitea 段**：Server DB dump 与附件复制先完成，然后才停 Gitea；窗口内只做 `pg_dump` + 复制仓库/实例文件；Gitea 起来并健康后才写 restic。
3. **只恢复被本组件停掉的实例**：备份开始时 Gitea 已在运行，才写恢复标记、停、结束后拉起并做 `/api/healthz` 健康校验；备份开始时已停（运维手动停/故障）则不停、不起、不写标记。
4. **健康门控**：`docker start` 后按 `docker port` 取宿主端口，轮询 `/api/healthz` 最多 90 秒；不健康 → 整轮失败 `gitea_unhealthy`，恢复标记保留。
5. **异常自愈**：正常异常/SIGTERM/SIGINT 由 `finally` 重新拉起；SIGKILL/OOM 由备份单元的 `ExecStopPost` 调 `resume-gitea`；掉电/整机崩溃由持久标记 `$STATUS_DIR/state/gitea-stopped` + 开机 oneshot `beecodeai-backup-gitea-resume-<部署>.service` 拉起。标记只表示「Gitea 被停了」，锁才表示「谁拥有这个停机窗口」；`resume-gitea` 先抢部署锁，抢不到直接退出并保留标记，不会在复制中途把 Gitea 拉起。停止/暂停共享资源的机制都要同时定义恢复所有者与门禁。
6. **数据库连接单一来源**：`pg_dump` 从 Gitea `app.ini` 的 `[database]` 读 `DB_TYPE/NAME/USER/PASSWD`（只接受 PostgreSQL）；`docker exec` 进内置 PG 容器执行，本地 socket 认证，失败时才用 `docker exec -i` + 临时 `.pgpass`（0600、经 stdin 写入、用完删除），密码不进宿主 argv/日志。源版本用同一认证路径查 `show server_version`，失败记 `unknown` 不阻塞。
7. **停机量级**：`docker stop` 与数据量基本无关；复制按保守 0.25 GB/s 折算（10GB≈40s、50GB≈3.3min、100GB≈6.7min），另加约 7 秒启停/健康。

## 状态目录契约（供 Server / APP 只读消费）

宿主目录按部署隔离：`/var/lib/beecodeai-backup/status/{部署}`。

~~~text
status/{部署}/
  enabled.json                         启用标记（install.py 写）
  state/gitea-stopped                  Gitea 恢复标记（仅备份/恢复命令读写；非运行记录）
  {YYYY-MM}/
    {runId}.jsonl                      一次运行一个文件，runId = 启动时刻-6位随机
~~~

- 每个 JSONL 文件是一行一个 JSON 对象的事件行：
  - `run_started`：`schema`、`event`、`deployment`、`kind`、`runId`、`occurredAt`。
  - `run_phase`：上述字段 + `phase`（backup：preflight / db_dump / attachments / gitea / manifest / data_repo；check：data_check；drill：restore / audit / gitea_restore / smoke）。
  - `run_finished`：上述字段 + `result`、`errorCode`、`errorMessage`（引擎写的中文错误说明，≤300 字符、不含密钥）、`durationMs`、`dbDumpBytes`、`attachmentsBytes`、`giteaBytes`（Gitea 仓库 + DB dump 体积，未启用为 0）、`repoTotalBytes`、`dataSnapshotId`、`serverBuildId`；drill 另有 `recoveryDurationMs`。
- 写入规则：文件首次 append 时创建；每条一次 write + fsync，只追加、不重写；状态目录 0755、文件与 `enabled.json` 0644。长阶段每 5 分钟追加一次同 `phase` 的心跳。
- 进行中判定：最新一次运行没有 `run_finished`，且最后一条事件在 15 分钟内。超过即「上次未完成」。SIGTERM / SIGINT 会写 `run_finished`；只有 SIGKILL / OOM / 掉电留下没有结束行的文件。
- `enabled.json`：`{"schema":1,"enabled":true,"deployment":"prod","enabledAt":"..."}`。**install.py 安装并 enable 时写入，`--disable`/`--uninstall` 删除；备份命令不生成、不改写**。重复 `--enable`（如升级重跑）保留原 `enabledAt`，避免重置「从未成功」的宽限。
- 三态：① 无 `enabled.json` → 未配置自动备份；② 有标记、无历史 → 已开启但未跑过；③ 有标记 + 最近记录 → 按 `result` 判断健康。
- 下游只读该目录；枚举 `{YYYY-MM}/*.jsonl`，坏行 / 半行 / 未知 event / `schema` 不等于 1 的行跳过，没有合法 `run_started` 的文件跳过。`state/` 不是运行记录，消费方忽略。

## 安装 / 启停（每个部署一套）

~~~bash
# 需要 root；默认前缀 /var/lib/beecodeai-backup/<部署>/app
sudo ./install.py --deployment prod --deploy-root ~/deploy/beecodeai-prod

# 停用（保留脚本与单元，删除启用标记）
sudo ./install.py --disable --deployment prod --deploy-root ~/deploy/beecodeai-prod
# 卸载（删除该部署的脚本与单元，保留配置与状态）
sudo ./install.py --uninstall --deployment prod --deploy-root ~/deploy/beecodeai-prod
~~~

安装后（以 prod 为例）：
- 代码：`/var/lib/beecodeai-backup/prod/app/bin/`
- 配置：`/etc/beecodeai/backup-prod.env`
- 口令：`/etc/beecodeai/restic-prod-password`
- 状态：`/var/lib/beecodeai-backup/status/prod`
- 单元：`beecodeai-backup-prod.timer`（每日 02:00）、`beecodeai-restore-drill-prod.timer`（每周日 04:00：先 `restic check --read-data` 全量校验，再恢复演练）、`beecodeai-backup-gitea-resume-prod.service`（开机 oneshot，有恢复标记才拉起 Gitea）

同一台宿主机可以安装多个部署（各自代码、配置、口令、仓库、状态、单元），互不影响；共享一块 USB 盘时用按盘的 flock 串行，一个部署卸载不会撞上另一个部署。

## 首次使用（一次性）

~~~bash
# 1) 装 restic（宿主机）
sudo apt-get install -y restic
# 2) 安装组件（创建口令文件、启用定时器与开机恢复单元、写 enabled.json）
sudo ./install.py --enable --deployment prod --deploy-root ~/deploy/beecodeai-prod
# 3) 按实际部署编辑 /etc/beecodeai/backup-prod.env
# 4) 插上交付出厂 U 盘，一条命令初始化 restic 仓（自动挂载/校验哨兵/卸载）
sudo ./install.py --init-repos --deployment prod --deploy-root ~/deploy/beecodeai-prod
# 5) 首发备份
sudo systemctl start beecodeai-backup-prod.service
~~~

> `/etc/beecodeai/restic-prod-password` 由 `install.py` 生成（0600），**必须另做离线副本**；丢失则仓库打不开。
>
> **演练不需要凭据**：`beecodeai-restore-drill-prod.service` 只读 `backup-prod.env`，不读取任何演练账号/令牌；恢复验证靠数据核对 + 隔离 Gitea/Server 的公开健康检查。

## 备份/数据卷（由装机 U 盘预置）

交付出厂 U 盘由 `deploy/provision/make-usb.sh` 制作，备份/数据卷是其中的**分区 ③**：
卷标固定 `beecodeai-backup`（ext4），根目录带哨兵 `.beecodeai-backup-volume`。
插上盘即可被识别，**不需要现场分区、格式化、写 fstab 或查 UUID**。

- 卷标固定，所有同款盘通用；备份配置用 `/dev/disk/by-label/beecodeai-backup`，不绑定单块盘的 UUID。
- 哨兵是身份标记：只有带哨兵的卷才会被 `Usb.mount()` 挂载，避免误挂普通盘。
- restic 仓建在该卷的 `<部署代号>/restic`（`install.py --init-repos` 创建，自动挂载/卸载）。
- 卷上空间可自由存放数据；装机后也可删除 `packages/` 里的安装包释放空间。

> 备份脚本按 `BEECODEAI_BACKUP_USB_DEVICE`（默认 `/dev/disk/by-label/beecodeai-backup`）+ 哨兵文件挂载；哨兵缺失即拒绝，避免挂错盘。
> restic 口令文件（`/etc/beecodeai/restic-<代号>-password`，0600）仍必须**离线另存**，丢失则备份不可恢复。
> 从旧版升级（曾按单盘 UUID 配置）：`install.py --enable` **不会覆盖已有配置**，需手动把 `BEECODEAI_BACKUP_USB_BY_UUID=<uuid>` 改为 `BEECODEAI_BACKUP_USB_DEVICE=/dev/disk/by-label/beecodeai-backup`。

## 手动运行

~~~bash
sudo systemctl start beecodeai-backup-prod.service
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /var/lib/beecodeai-backup/prod/app/bin/beecodeai-backup backup --dry-run
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /var/lib/beecodeai-backup/prod/app/bin/beecodeai-backup check
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /var/lib/beecodeai-backup/prod/app/bin/beecodeai-backup restore-drill [--keep]
sudo BEECODEAI_BACKUP_ENV_FILE=/etc/beecodeai/backup-prod.env /var/lib/beecodeai-backup/prod/app/bin/beecodeai-backup resume-gitea
~~~

> `--dry-run` 不写状态文件，但仍会执行 Server dump、附件复制与 Gitea 停机快照；`check` 不接受参数、`restore-drill` 只接受 `--keep`，多余参数会报错并以退出码 2 结束（不写状态）；`backup` 参数错误会写 `failure/config` 并以 1 退出。

## 恢复手册（单仓）

灾难恢复（新机/异地）前提：**同 buildId 的离线包**（镜像是 `docker load` 自包内 `images/<arch>/beecodeai-server.docker`，备份不含镜像）、**restic 仓 + 口令**。

### 隔离恢复（验证/演练）

~~~bash
# 1) 准备配置与口令文件（restic-password / backup.env）
# 2) 挂载 U 盘并确认哨兵 .beecodeai-backup-volume
# 3) 隔离恢复到独立代号（不得沿用 prod）
sudo /var/lib/beecodeai-backup/<d>/app/bin/beecodeai-backup restore --deployment drill \
                --data-dir /var/lib/beecodeai-backup/restore-drill \
                --target-port 19630 --data-snapshot latest
~~~

- 必须用**独立部署代号 / data-dir**（容器/卷/网络名固定 `beecodeai-<代号>-*`，沿用 `prod` 会冲突）。
- `restore` 会把 Server DB 与 Gitea DB 恢复到临时 PostgreSQL，起隔离 Server 并做健康检查；**不启动隔离 Gitea**（演练由 `restore-drill` 负责）。
- `deploy.env` 与 Server / Gitea 数据在同一个快照里恢复；恢复读**快照内**的 `deploy.env`，不读宿主当前文件，所以新机/异地恢复不依赖宿主是否有这份配置。
- 恢复 Server **不回滚 migration**；需要数据回退按本备份恢复。

### 真实部署灾难恢复（宿主机）

1. 停 Gitea（如运行）；确认无连接。
2. 确保 `gitea` role 与库存在：role 不存在用 `app.ini` 的 `PASSWD` 创建；库不存在 `CREATE DATABASE gitea OWNER gitea`，已存在 `ALTER DATABASE gitea OWNER TO gitea`。
3. `pg_restore --clean --if-exists -U gitea -d gitea`（统一用 `gitea`）；若用 `beecodeai` 恢复，再执行 `ALTER DATABASE gitea OWNER TO gitea` + `REASSIGN OWNED BY beecodeai TO gitea`。
4. 按 `deploy.env` 恢复 Server DB / 附件（现有流程），按 `deploy.env` 起 Gitea。
5. 恢复 Gitea 文件与权限：

| 备份内路径 | 恢复到 | 属主 / 权限 |
|---|---|---|
| `deploy.env` | `$DATA_DIR/deploy.env` | root:root 0600 |
| `gitea-etc/app.ini` | `$GITEA_DATA_DIR/gitea/conf/app.ini` | git:git 0600 |
| `gitea-etc/jwt/` | `$GITEA_DATA_DIR/gitea/jwt/` | git:git；`private.pem` 0600 |
| `gitea-etc/ssh/` | `$GITEA_DATA_DIR/ssh/` | root:root 0700；`ssh_host_*_key` 0600 |
| `gitea-etc/admin-password` | `$GITEA_DATA_DIR/admin-password` | root:root 0600 |
| `gitea/git/repositories/` | `$GITEA_DATA_DIR/git/repositories/` | git:git（保留原模式；root 恢复后 `chown -R 1000:1000`） |

6. `docker start` Gitea → `/api/healthz` 通过。
7. `docker exec -u git <容器> gitea admin regenerate keys` + `... regenerate hooks`（重建 `git/.ssh/authorized_keys` 与仓库 hooks）。
8. 对代表性仓库 `git -c safe.directory=* fsck` 并核对 HEAD。

## 恢复演练校验（每周日）

1. 从唯一仓恢复 latest 到隔离代号（独立容器/卷/网络/端口，绝不沿用 `prod`）。
2. `beecodeai-backup audit` 校验：Server dump sha256 ↔ MANIFEST、附件文件数/字节 ↔ MANIFEST、`deploy.env` sha、Gitea 仓库文件数/字节/仓库数、Gitea DB dump sha、`gitea-etc` 逐文件 sha、**逐表行数（恢复 ↔ MANIFEST）**；与 live 库无关。
3. 起隔离 Gitea：临时 PostgreSQL 用 `app.ini` 的 `NAME/USER/PASSWD` 预建 role/库，`pg_restore`，按上表放文件，随机端口启动；`gitea admin regenerate keys|hooks` → `/api/healthz` → 对代表性仓库 `git fsck` + `rev-parse HEAD`。
4. 起隔离 Server → `POST /api/server/health`（公开健康检查；演练不依赖任何账号）。
5. 把实际恢复耗时写为状态字段 `recoveryDurationMs`；`--keep` 保留隔离资源用于排查。
6. 隔离 Gitea / 临时 PG 镜像缺失时 fail loud，**不联网 pull**；临时 PG 与目标 PG 主版本策略：内置/外部 PG 12–17 统一用随包 17 客户端与 17 临时 PG，源 PG >17 fail loud。

## 从旧「数据仓 + 密钥仓」升级

- 新版只读写**单仓**；`install.py` 升级/卸载**不删除**旧的 `restic-<部署>-key-password` 与旧 `backup.env`（含 `BEECODEAI_BACKUP_KEY_*` 行），但新代码不再使用它们。
- 升级后**立即跑一次新备份**（含 `deploy.env` 与 Gitea 的单仓快照），验证通过前不删旧密钥仓。
- 旧快照只能用旧版本（两仓逻辑）恢复；新版本 `restore` / `restore-drill` 只读单仓。窗口期内若发生灾难，用旧版本 + 两仓恢复。
- 旧两仓按保留策略过期 / 归档后再删除旧口令文件。

## 失败与告警边界

- 备份/校验/演练失败时：命令**非 0 退出**、状态文件写 `result=failure` + `errorCode`、systemd 单元 failed；统一退出清理覆盖所有退出路径（含失败与信号），并保证卸载 U 盘、删除暂存、不残留挂载。
- **Gitea 停机窗口**：任何失败/信号都会尝试重新拉起；只有健康通过才删恢复标记。SIGKILL/OOM 由 `ExecStopPost`，掉电由开机 oneshot 兜底。健康校验失败时整轮失败，不会出现「Gitea 没起来却显示备份成功」。
- **定时器重叠**：同一部署的任务由该部署的 flock 串行化，后到者写 `result=skipped` + `errorCode=locked` 并成功退出（跳过不是失败、不触发告警）；同一块 USB 盘由按盘的 flock 串行，避免一个部署卸载时撞上另一个部署。
- **失败可见性靠 App 界面**：本组件只写状态目录，由 Server/APP 只读消费展示；宿主**不主动外发**通知（无 Webhook / 邮件 / dead-man 外发）。
- 排查：`journalctl -u beecodeai-backup.service`、`journalctl -u beecodeai-backup-gitea-resume.service`、`mountpoint -q /mnt/beecodeai-backup`、状态目录最近一条。

## 目录结构

~~~text
deploy/installer/backup/
  README.md
  install.py
  bin/beecodeai-backup
  bin/engine/{core,backup,gitea,restore,drill,check,audit,cli}.py
  config/backup.env.example           含 __DEPLOYMENT__ / __PREFIX__ 占位符
  systemd/{beecodeai-backup,beecodeai-restore-drill}.{service,timer}
  systemd/beecodeai-backup-gitea-resume.service   开机恢复 Gitea（按部署渲染）
  tests/backup-contract.test.mjs
~~~
