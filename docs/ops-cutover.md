# 运维拆线：切到反向 WebSocket 隧道（Server↔Daemon）

本文是把一套已在运行的 BeeCodeAI 从「Server 直连 Daemon（HTTP）」切到「Daemon 反向 WebSocket 隧道」的一次性运维步骤。

**核心约束**：本次切换**无 DB 迁移、无灰度、无双模兼容**。Server 与 Daemon 必须一次性升到**同一版本**，不能只升一端；**回滚也是整栈同版本回退**。

配合阅读：[企业部署 Runbook](enterprise-runbook.md)（Server 容器 / daemon 安装升级命令）、[Daemon 部署手册](deploy-daemon.md)（监听地址与端口）、[HTTP API 规范](http-api.md) §6、[ADR-002](architecture-decisions.md)。

---

## 0. 切换前检查（T-1）

1. 选维护窗口，确认**无在途会话**：Webapp 会话列表全部处于空闲/已结束，没有正在运行的 Turn。
2. 备份（可回滚的前提）：
   - **Server 数据库**（bundled PG；external 模式用 external.env 里的 DB URL，不打印到日志）：
     ```bash
     mkdir -p ~/backups/beecodeai-<代号>
     docker exec beecodeai-postgres-<代号> pg_dump -U beecodeai -d beecodeai \
       --format=custom --no-owner --no-acl \
       > ~/backups/beecodeai-<代号>/db-$(date +%Y%m%d%H%M%S).dump
     # external 模式：
     # set -a; . ~/deploy/beecodeai-<代号>/external.env; set +a
     # pg_dump "$BEECODEAI_SERVER_DATABASE_URL" --format=custom --no-owner --no-acl > <备份路径>.dump
     ```
   - **Server 数据目录**（含 0600 的 `deploy.env`/`external.env`）与**每台 Daemon 数据根**：
     ```bash
     cp -a ~/deploy/beecodeai-<代号> ~/backups/beecodeai-<代号>/server-data-$(date +%Y%m%d%H%M%S)
     cp -a ~/.beecodeai-<代号>     ~/backups/beecodeai-<代号>/daemon-data-$(date +%Y%m%d%H%M%S)
     ```
     Windows Daemon 数据根 `%LOCALAPPDATA%\BeeCodeAI-<代号>` 用文件复制或系统快照备份。
3. 记录当前整栈版本（回滚要回到它，回滚必须整栈同版本）：
   ```bash
   # Server buildId（metadata.json 与健康接口同源）
   curl -sS -X POST -H 'content-type: application/json' -d '{}' <serverUrl>/api/server/health
   curl -sS <serverUrl>/dl/<buildId>/metadata.json
   # 每台 Daemon
   ~/.beecodeai-<代号>/bin/beecodeai daemon status --json
   ```
4. 准备**同一 buildId** 的整栈离线包：Server 镜像 + 各平台 Daemon 制品（Linux tar.gz / macOS zip / Windows 裸 daemon exe）。切换期间不要混用不同 buildId。
5. 盘点历史机器：升级前由旧安装器创建过入站规则的主机，记下部署代号，供第 2 步删除。

## 1. 整栈同版本升级

**先升 Server，再尽快升完全部 Daemon**（或反之，但必须在同一维护窗口内完成）。切换期间隧道尚未两端就绪，Daemon 会短暂掉线，属同步升级的预期；Daemon 本机的 Runtime/工作区不依赖这条连接，不会丢数据。

### 1.1 Server

按 [Runbook 2.3](enterprise-runbook.md) 带新离线包无参重跑：

```bash
cd beecodeai-enterprise-<buildId>
sudo ./deploy.sh
# external 模式刷新外部配置：sudo ./deploy.sh --external-env-file /secure/beecodeai-server.env
```

- Server 启动会自动执行数据库 migration；**本改造没有新增迁移**，与旧库直接兼容。
- 升级后 Server 只接受反向隧道，不再回连 `computers.daemonEndpoint`。

### 1.2 Daemon（所有主机）

把每台 Daemon 升到**同一 buildId**：

- 界面：电脑详情 → 有新版本时点「升级」，选到目标 buildId；
- 静默/离线：解压同版本安装包后重跑安装入口（保留现有配置）：
  - Linux/macOS：`bash install.sh --config '<配置码>' --deployment <代号>`（已有有效配置时可省略 `--config`）；
  - Windows：`BeeCodeAI-Setup.exe /S --config '<配置码>'`，或界面升级。

- 新 Daemon 启动后主动连接 Server 的 `/api/ws/daemon`，连接成功即完成注册；不再向 Server 自报地址。
- 升级/卸载**不再创建或删除任何入站防火墙规则**；Windows hostSync 原地升级也不碰防火墙。

## 2. 删除旧防火墙规则（历史机器）

旧版本在 Windows 上由提权 Setup 创建过程序级入站规则，规则名：

```text
BeeCodeAI-<deployment>-Daemon-Inbound-TCP
```

新版本 Daemon 只绑 loopback，该规则**即使残留也不再起作用（惰性）**；删除只为收敛安全面，不影响功能。在每台历史 Windows 机器上以**管理员 PowerShell**执行：

```powershell
Get-NetFirewallRule -Name "BeeCodeAI-<deployment>-Daemon-Inbound-TCP" -ErrorAction SilentlyContinue |
  Remove-NetFirewallRule

# 复核：无同名规则、也无指向 beecodeai.exe 的旧入站规则
Get-NetFirewallRule -DisplayName "BeeCodeAI Daemon <deployment>" -ErrorAction SilentlyContinue
```

Linux/macOS 无此规则，跳过。安装器与 hostSync 都不再管理防火墙，这一步需要运维显式执行一次。

## 3. 旧配置 / 端点清理

- **`computers.daemonEndpoint`（废弃列）**：代码已零读写，仅 `schema.ts` 保留列并标 deprecated。**无需、也不要手工执行任何 SQL/DDL**；不做数据迁移，手工删列反而会与后续代码迁移冲突。
- **旧 `daemonUrl`（注册/心跳字段）**：已从注册与心跳协议删除；Daemon 配置 `daemon-config.json` 只含 `serverUrl`/`computerId`/`computerToken`。历史配置里若有多余字段，安装/升级不会读取，保持原样即可，无需清理。
- **Worker/CLI `session-context` 里的 `daemonUrl`** 指向本机 `http://127.0.0.1:<port>`，是本地 CLI/worker 的正常访问路径，不是待清理的旧端点。
- 无需修改任何网络/防火墙放行即可完成切换；切换后 Server 不再需要能访问 Daemon 端口。

## 4. 切换后检查

### 4.1 监听与隧道

```bash
# 1) Daemon listener 只绑 loopback（每台 Daemon）
ss -ltnp | grep beecodeai          # 只应出现 127.0.0.1:<port>
# 2) 端口发布文件与进程一致
~/.beecodeai-<代号>/bin/beecodeai daemon status            # 显示运行端口/instanceId
# 3) 外部地址不可达（从另一台机器或本机非 loopback 源地址）
curl -sS -m 2 http://<本机 LAN IP>:<port>/api/daemon/status   # 预期连接失败/超时
# 4) 隧道已连接（Server 视角，需 Human 登录 token）
curl -sS -X POST -H 'content-type: application/json' -H 'authorization: Bearer <token>' \
  -d '{"id":<computerId>}' <serverUrl>/api/computer/status      # 预期 online=true + 正确 buildId
```

### 4.2 12 入口可用（Server→Daemon 全经隧道）

仓库内脚本 `deploy/acceptance/bin/pr4-ws-tunnel-acceptance.mjs` 起真实 Server + 真实 Daemon，先注入 iptables 阻断到 Daemon listener 的入站，再逐项验证 §2.3 的 12 入口、断线重连与 Server 重启，结束时清理进程与临时库。也可按产品界面手工走一遍：

按产品界面走一遍即可覆盖 §2.3 全部入口：

| # | 入口 | 检查动作 | 期望 |
|---|---|---|---|
| 1 | `computer/verify`（隧道就绪 probe） | Daemon 上线 | `computer/status` online + buildId |
| 2/3 | `transient-routes`（一元 + 二进制流） | 查看会话状态/用量、执行 Agent self-test、下载 skill | 有正常返回，无 `ComputerOffline` |
| 4 | `computer/status` | 电脑详情页 | online、buildId、资源信息一致 |
| 5/6 | `workfile/validate`、`workfile/read` | 打开任务交付的 Workfile 引用并下载 | 内容完整、sha256 与源文件一致 |
| 7 | `pull-request/*` | 查看/合并一个 PR | 正常返回 PR 状态 |
| 8/12b | Daemon 任务根扫描（`daemon/task/cleanupCandidates` + 本地删除） | 关闭任务、等 TTL 后被扫描回收 | 根目录删除、任务行保留 |
| 9/12c | `session/stop`、coordinator close/ensure | 停止/重新激活会话 | 状态正确流转 |
| 10 | `acceptance-fault-routes` | 仅验收环境：terminateWorker/terminateSelf | 正常返回（生产环境无此路由） |
| 11 | `session/messagesStream` | 打开一个会话，观察实时消息 | 事件实时到达、顺序正确 |
| 12a | `agent-self-test` | 在 Agent 详情发起 self-test | 收到自检回复 |

### 4.3 Windows 真机专项

在升级后的 Windows 机器上：

```powershell
Get-NetFirewallRule -Name "BeeCodeAI-<deployment>-Daemon-Inbound-TCP" -ErrorAction SilentlyContinue  # 预期空
Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq <port> | Select LocalAddress,LocalPort  # 预期只有 127.0.0.1
# 从同网段另一台机器访问 http://<windows-lan-ip>:<port>/api/daemon/status 预期失败
```

## 5. 回滚（整栈同版本）

本改造**无 DB 迁移**，回滚不需要数据回退（只要升级期间没有其他版本引入迁移）。但回滚必须**整栈同版本**：

1. 停维护窗口内新增工作；
2. Server 回退到旧 buildId（按 [Runbook 2.4](enterprise-runbook.md)：把 `docker-compose.yaml` 的 server image 改回旧 buildId 后 `up -d`）；
3. **每台 Daemon 降级到同一旧 buildId**（界面升级可选历史版本，或重跑旧版本安装包）。

**为什么必须一起回**：旧 Server 只会用 `daemonEndpoint` 直连 Daemon 端口，而新 Daemon 只绑 loopback、不相容；旧 Server 也读不懂反向隧道。只回 Server 或只回 Daemon 都会导致全部 Server→Daemon 调用失败。

回滚后按旧版本口径恢复：Server 能直连 Daemon 的注册地址；如需重新放行 Daemon 端口，按旧版 [Daemon 部署手册] 的端口/防火墙章节处理。
