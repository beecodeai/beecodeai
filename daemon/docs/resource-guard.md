# 资源管控 — 配置与运维

## 概述

daemon 在 Linux 通过 cgroup v2 对每个 Agent Session 进行资源隔离（CPU/内存/IO/进程数），在 macOS 通过独立 PGID scope、在 Windows 通过 native worker host 已有的 Job Object 管理 Worker/Runtime 进程树，并具备统一 kill/close ownership。P4 在 Linux 资源统计基础上增加了 API 可观测性（`daemon/resource`）和前端资源管理界面。

### 核心机制

| 机制 | 说明 |
|------|------|
| **cgroup 隔离** | 每个 session 创建独立 cgroup，限制 CPU/内存/pids |
| **macOS PGID ownership** | detached Worker 作为进程组长，scope 通过负 PGID 统一 kill 和清理 |
| **Windows Job ownership** | native worker host 持有 `KILL_ON_JOB_CLOSE` Job，scope 终止 host 即回收 Worker/Runtime 子树 |
| **自动熔断** | 5s 采样 → 检测异常 → interrupt → grace → kill |
| **熔断维度** | CPU（持续满载+限流）、内存（sessions PSI 超阈值）、IO（sessions PSI 超阈值）、pids（接近上限） |
| **API 可观测** | `daemon/resource` 查看全局 + per-session 资源状态 |
| **存储保护** | 实时读取普通磁盘容量和 BTRFS Metadata runway；确认 critical 时阻止新增高写入目录 |
| **前端管理** | 手机端「系统」页查看/手动关闭 session |
| **heavy workload** | Agent CLI 请求本机 Daemon，由 Daemon 在独立 cgroup 中启动重负载进程，跳过 session 限额 |

### Heavy Workload

daemon 使用以下 cgroup 层级，使熔断压力域与可处置的 session 域一致：

```text
<delegated-root>/
├── daemon/
├── heavy/<name>/
└── sessions/<session-id>/
```

`heavy` 与 `sessions` 同级，用于执行 VM、Docker、大编译等超过 session 限额的重负载命令。heavy 产生的 PSI 不进入 `sessions/`，因此不会触发 session 熔断。

```bash
beecodeai heavy <name> -- <cmd>       # 启动（同名已存在则拒绝）
beecodeai heavy ls                    # 列出所有
beecodeai heavy stop <name>           # 停止
```

- **配额**：占 daemon 配额的 80%（固定常量 `HEAVY_QUOTA_PERCENT`，见 `src/resources/limits.ts`）
  - 例如 daemon CPU=80% physical, MemoryMax=80% physical → heavy CPU=64% physical, MemoryMax=64% physical
- **生命周期**：跨 session 存活；**daemon restart 会清理 heavy 进程**（`KillMode=mixed`）
- **所有权**：CLI 只调用 `/api/daemon/heavy/start|list|stop`，不直接读取或写入 cgroup；Daemon 只把启动出的 child PID 写入 workload，绝不迁移自身 PID

### Heavy 的执行目录与环境

`beecodeai heavy <name> -- <cmd> [args...]` 以调用 CLI 时的实际执行条件启动 workload：

- start 请求携带 `process.cwd()`、字符串环境副本和原始 argv 数组；argv 不拼接成 shell 字符串，空参数、Unicode、引号和反斜杠保持原样；
- Daemon 在创建 cgroup claim 前验证 cwd 存在且为目录；相对 executable 和相对 PATH 条目都按该 cwd 解析；
- bare command 只按请求 PATH 查找，不读取 Daemon service PATH，也没有默认 PATH 或 cwd fallback；
- Daemon 严格解析 `BEECODEAI_SESSION_CONTEXT`，从 PATH 的任意位置删除该 Session 的 wrapper 目录，然后删除 context；HOME、locale、代理、Provider 与普通用户变量保持调用方值；
- cgroup launcher 固定使用 Linux `/bin/bash`，只负责 self-attach、readiness 和 `exec "$@"`，不运行 login profile，也不读取调用方或 Daemon 的 `SHELL`；
- cwd、Session context 或 executable 无效时 start 明确失败，不启动 workload。

这使 Heavy 与 Agent 在调用点直接执行命令的 PATH、cwd 和普通环境一致，但不会把 Session 身份或 Guard wrapper 带到独立 workload 中。Heavy CLI 必须从有效 Agent Session 环境调用；缺少 canonical Session context 会被拒绝。
- **去重**：同名 workload 拒绝重复创建

### 运行环境要求

- **内核**: Linux 5.19+ （支持 memory.peak）
- **cgroup**: cgroup v2 统一层级
- **权限**: daemon 启动用户需能写 `/sys/fs/cgroup` 子树

### 降级行为

macOS 不使用 cgroup：ResourceGuard 创建 PGID scope，支持 `attachPid`、整组 hard kill 和空组确认，但不提供**会话级** CPU/内存/IO 统计。只有 `kill(-pgid, 0)` 返回 `ESRCH` 才表示已清空。Darwin 在进程组只剩待回收僵尸的短暂窗口会返回 `EPERM`，`waitUntilEmpty` 会在既有 timeout 内继续轮询；持续到 timeout 的 `EPERM` 和其他未知错误会原样暴露。

Windows 不使用 cgroup：ResourceGuard 记录 worker gate 上报的 native host PID。终止该 host 会关闭其 Job handle，由 Windows 的 `KILL_ON_JOB_CLOSE` 原子回收 Job 内 Worker 和 Runtime 后代；scope 以 host PID 消失确认 ownership 已释放，但不提供**会话级** CPU/内存/IO 统计。

Linux cgroup v2 不可用（cgroup v1 / 未 delegate）、验证脚本显式禁用资源保护或未知平台时，系统降级为 Noop 模式：
- 不创建 session cgroup，无资源隔离
- API 返回 `isolation: 'noop'` + 降级原因
- 前端状态标标注「会话未监控」

## 固定资源档

资源/CPU/卡死参数是代码内固定常量（资源与监控见 `src/resources/limits.ts`，StallDetector 见
`src/resources/stall-detector.ts` 的内置默认），不再通过环境变量配置。下表是当前取值；
调整需改代码常量并升级。

### daemon 级资源限额

| 参数 | 含义 | 值 | 说明 |
|----------|------|--------|------|
| `DAEMON_CPU_QUOTA_PERCENT` | daemon 总 CPU 配额（占物理核数百分比） | 80% | 例如 16 核 × 80% = 12.8 核 |
| `DAEMON_MEMORY_HIGH_PERCENT` | daemon 内存软限制（占物理内存百分比） | 70% | 超过后开始回收 page cache |
| `DAEMON_MEMORY_MAX_PERCENT` | daemon 内存硬上限（占物理内存百分比） | 80% | 超过触发 OOM |

### per-session 资源限额

per-session 限额以 daemon 总限额为基数计算。

| 参数 | 含义 | 值 | 说明 |
|----------|------|--------|------|
| `SESSION_CPU_QUOTA_PERCENT` | session CPU 配额（占 daemon CPU 配额百分比） | 50% | 12.8 × 50% = 6.4 核 |
| `SESSION_MEMORY_HIGH_PERCENT` | session 内存软限制（占 daemon 内存软限制百分比） | 30% | |
| `SESSION_MEMORY_MAX_PERCENT` | session 内存硬上限（占 daemon 内存硬上限百分比） | 30% | |
| `CGROUP_PIDS_MAX` | per-session 进程数硬上限 | 1024 | 同时影响 cgroup pids.max 和 monitor 熔断基准 |
| `HEAVY_QUOTA_PERCENT` | heavy workload 占 daemon 配额百分比 | 80% | heavy cpu.max = daemon CPU% × 80%；memory = daemon memory% × 80% |

### 熔断监控参数

内存和 IO 熔断只读取 `sessions/memory.pressure`、`sessions/io.pressure`。

- **内存**：`memory.pressure full avg10` 连续 30 秒 ≥ 60 → 选 `memory.stat anon` 最大且大于 0 的 session，interrupt → grace → kill。
- **IO**：some 与 full 两条条件**各自独立计时**，任一自身连续 60 秒满窗即触发：`io.pressure some avg10 ≥ 50` 或 `io.pressure full avg10 ≥ 20`。同一轮两条都满窗只关闭一次（some 优先）；条件中断后该分支窗口归零，kill 后两个窗口一起清空。victim 选本地 `io.pressure.some.avg10` 最大且大于 0 的 session。
- 内核侧写回 / btrfs 提交卡住时 `full` 往往上不去，`some` 是主信号；`full` 是补充条件。

| 参数 | 含义 | 值 | 说明 |
|----------|------|--------|------|
| `RESOURCE_MONITOR_INTERVAL_MS` | 采样间隔 | 5000ms | |
| `CPU_SUSTAINED_WINDOW_MS` | CPU 持续满载判定窗口 | 15000ms | |
| `CIRCUIT_BREAKER_GRACE_MS` | interrupt → kill 等待时间 | 5000ms | |
| `CPU_THROTTLE_RATIO_THRESHOLD` | CPU 限流比例阈值 | 0.5 | 即 50% 的调度周期被限流 |
| `CPU_OUTPUT_STALL_MS` | CPU 输出停滞判定阈值 | 120000ms (2min) | session 无输出超此时间视为停滞 |
| `CPU_HIGH_FREQ_APPEND_RATE` | CPU 高频输出阈值 (events/s) | 100 | |
| `IO_SOME_PRESSURE_THRESHOLD` | IO some avg10 触发阈值 | 50% | 主信号，独立计时 |
| `IO_FULL_PRESSURE_THRESHOLD` | IO full avg10 触发阈值 | 20% | 补充条件，独立计时 |
| `IO_PRESSURE_SUSTAINED_MS` | IO 压力持续窗口 | 60000ms (60s) | some / full 各自连续满窗才触发 |

### StallDetector 参数

| 参数 | 含义 | 值 | 说明 |
|----------|------|--------|------|
| `sampleIntervalMs` | 采样间隔 | 30000ms | |
| `minTurnAgeMs` | turn 最小运行时长 | 600000ms (10min) | |
| `cpuHotPercent` | CPU hot 判定阈值（单核百分比） | 80% | |
| `spamRateThreshold` | spam 输出速率阈值 (events/s) | 100 | |
| `spamHotWindowMs` | spam-hot 窗口 | 180000ms (3min) | |
| `spamHotMaxStrikes` | spam-hot max strikes | 2 | |
| `spamHotAutoKillEnabled` | spam-hot auto-kill 开关 | false | |
| `quietHotOutputStallMs` | quiet-hot 输出停滞窗口 | 600000ms (10min) | |
| `quietHotMaxStrikes` | quiet-hot max strikes | 3 | |
| `graceMs` | StallDetector grace | 30000ms | |

## API 使用

### `daemon/resource` — 查看资源状态

```
POST /api/daemon/resource
```

返回全局隔离状态、sessions 聚合 PSI、整机内存占用（`systemMemory`）、daemon 限额、存储健康和所有活跃 session 的资源指标（CPU 核数/内存/IO/进程数/熔断状态）。存储信息在请求时实时读取，不做后台采样：

- 普通容量：已用 `>=85%` 为 warning，`>=95%` 为 critical（阈值可用 `BEECODEAI_DISK_WARNING_PERCENT` / `BEECODEAI_DISK_BLOCK_PERCENT` 覆盖）。
- BTRFS Metadata runway：`<8 chunks` 为 warning，`<4 chunks` 为 critical。runway 是“当前已分配 Metadata 区可继续使用的 chunk 数 + 设备未分配空间还能扩出的 Metadata chunk 数”；单设备、单 metadata profile 时计算，其他布局返回 unavailable。
- 整机内存 `systemMemory`：跨平台读取（Linux `/proc/meminfo` 的 `MemAvailable`、macOS `vm_stat` 活动内存、Windows/其他 `os.freemem()` 即可用物理内存）；读取失败时**缺省该字段**，前端显示「暂不可获取」，不产出 0/0 或 NaN。
- 子卷统计：只展示文件系统总数、Task 树数量、Task 内嵌套数量、关闭超过 TTL 仍残留的 Task 数量，不参与写入闸门。

普通容量或 Metadata runway 确认为 critical 时，新增 workdir、引用仓库和 Task 存储会被阻止；warning 仅提示。BTRFS 采集失败、非 BTRFS 或不支持的多设备布局会 fail-open，不会因监控不可用而停止业务。系统不会自动执行 `balance`、`scrub` 或删除异常子卷。

### `session/close` — 关闭 session（优雅 + 强制释放）

```
POST /api/session/close { id: "<session-id>" }
```

执行优雅关闭 → Worker supervisor 最多等待 2s → cgroup drain 超时（3s）后执行 `cgroup.kill` 原子杀进程树 → `rmdir` 清理 cgroup。

## 故障处理

### 某 session 吃满 CPU/内存

1. 打开「系统」页查看 CPU/内存排行
2. 找到消耗异常的 session
3. 观察熔断徽章：
   - **已被压制**：系统正在处理，等待自动恢复
   - **无徽章但高消耗**：手动关闭（点 ✕）
4. 关闭后 cgroup 自动清理，资源立即释放

### session 域整体资源紧张

1. 查看 `daemon/resource` 的 `guard.status`（内存/IO PSI）
2. 若 PSI warning/critical，系统会自动选 victim 进行熔断
3. 手动关闭部分不重要的 session 释放空间

### Noop 降级

若 API 返回 `isolation: 'noop'`，说明 cgroup v2 不可用。前端状态标会显示「会话未监控」。需检查：
- 是否 Linux 系统
- cgroup v2 是否启用（`/sys/fs/cgroup/cgroup.controllers` 存在）
- systemd unit 是否配置 `Delegate=yes`

## 调优建议

资源档已固化为代码常量，调整需改 `src/resources/limits.ts`（配额、熔断窗口）并升级：

- **CPU 配额偏紧**：增大 `SESSION_CPU_QUOTA_PERCENT`（当前 50%）
- **熔断太激进**：增大 `CPU_SUSTAINED_WINDOW_MS` 或 `CIRCUIT_BREAKER_GRACE_MS`
- **内存 OOM 频繁**：增大 `SESSION_MEMORY_MAX_PERCENT`
- **开发调试**：以 `new ResourceGuard(undefined, { disable: true })` 关闭资源管控（仅验证脚本使用）

## Heavy 正式产物验收

安装并启动与待验收 SHA 对应的正式单文件 Daemon 后，在一个有效 Agent Session 中运行：

```bash
cd daemon
BEECODEAI_HEAVY_VERIFY_BINARY="$PWD/dist/production/beecodeai-linux-x64" \
  npm run verify:heavy-environment
```

arm64 使用 `beecodeai-linux-arm64`。脚本要求 CLI 与已安装 Daemon 的 Build ID 完全一致，并输出 ELF SHA-256；它验证两个 cwd、调用方 PATH 命令、相对 executable、复杂 argv、Session context/wrapper 清理、普通与 Provider 环境保留、Daemon PATH 隔离，以及 `heavy stop` 后 leader/孙进程退出。任何前置条件或断言失败均非零退出，不提供开发构建或旧协议 fallback。
