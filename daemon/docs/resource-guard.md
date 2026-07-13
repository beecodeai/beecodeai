# 资源管控 — 配置与运维

## 概述

daemon 通过 Linux cgroup v2 对每个 Agent Session 进行资源隔离（CPU/内存/IO/进程数），并具备自动熔断保护。P4 在此基础上增加了 API 可观测性（`daemon/resource`）和前端资源管理界面。

### 核心机制

| 机制 | 说明 |
|------|------|
| **cgroup 隔离** | 每个 session 创建独立 cgroup，限制 CPU/内存/pids |
| **自动熔断** | 3s 采样 → 检测异常 → interrupt → grace → kill |
| **熔断维度** | CPU（持续满载+限流）、内存（daemon PSI 超阈值）、IO（daemon PSI 超阈值）、pids（接近上限） |
| **API 可观测** | `daemon/resource` 查看全局 + per-session 资源状态 |
| **前端管理** | 手机端「系统」页查看/手动关闭 session |
| **heavy workload** | `beecodeai heavy <name> -- <cmd>` 在独立 cgroup 中执行重负载命令，跳过 session 限额 |

### Heavy Workload

`heavy` 是 daemon 内的独立 cgroup（与 session-* 同级），用于执行 VM、Docker、大编译等超过 session 限额的重负载命令。

```bash
beecodeai heavy <name> -- <cmd>       # 启动（同名已存在则拒绝）
beecodeai heavy ls                    # 列出所有
beecodeai heavy stop <name>           # 停止
```

- **配额**：占 daemon 配额的 `BEECODEAI_HEAVY_QUOTA_PERCENT`%（默认 80%）
  - 例如 daemon CPU=70% physical, MemoryMax=60% physical → heavy CPU=56% physical, MemoryMax=48% physical
- **生命周期**：跨 session 存活；**daemon restart 会清理 heavy 进程**（`KillMode=control-group`）
- **去重**：同名 workload 拒绝重复创建

### 运行环境要求

- **内核**: Linux 5.19+ （支持 memory.peak）
- **cgroup**: cgroup v2 统一层级
- **权限**: daemon 启动用户需能写 `/sys/fs/cgroup` 子树

### 降级行为

当 cgroup v2 不可用时（非 Linux / cgroup v1 / 未 delegate），系统降级为 Noop 模式：
- 不创建 session cgroup，无资源隔离
- API 返回 `isolation: 'noop'` + 降级原因
- 前端标注「未隔离」

## 环境变量配置

所有配置项通过环境变量设置，均有安全默认值。

### daemon 级资源限额

| 环境变量 | 含义 | 默认值 | 说明 |
|----------|------|--------|------|
| `BEECODEAI_DAEMON_CPU_QUOTA_PERCENT` | daemon 总 CPU 配额（占物理核数百分比） | 70% | 例如 16 核 × 70% = 11.2 核 |
| `BEECODEAI_DAEMON_MEMORY_HIGH_PERCENT` | daemon 内存软限制（占物理内存百分比） | 50% | 超过后开始回收 page cache |
| `BEECODEAI_DAEMON_MEMORY_MAX_PERCENT` | daemon 内存硬上限（占物理内存百分比） | 60% | 超过触发 OOM |

### per-session 资源限额

per-session 限额以 daemon 总限额为基数计算。

| 环境变量 | 含义 | 默认值 | 说明 |
|----------|------|--------|------|
| `BEECODEAI_SESSION_CPU_QUOTA_PERCENT` | session CPU 配额（占 daemon CPU 配额百分比） | 50% | 11.2 × 50% = 5.6 核 |
| `BEECODEAI_SESSION_MEMORY_HIGH_PERCENT` | session 内存软限制（占 daemon 内存软限制百分比） | 30% | |
| `BEECODEAI_SESSION_MEMORY_MAX_PERCENT` | session 内存硬上限（占 daemon 内存硬上限百分比） | 30% | |
| `BEECODEAI_CGROUP_PIDS_MAX` | per-session 进程数硬上限 | 1024 | 最小 64；同时影响 cgroup pids.max 和 monitor 熔断基准 |
| `BEECODEAI_HEAVY_QUOTA_PERCENT` | heavy workload 占 daemon 配额百分比 | 80% | heavy cpu.max = daemon CPU% × 80%；memory = daemon memory% × 80% |

### 熔断监控参数

| 环境变量 | 含义 | 默认值 | 说明 |
|----------|------|--------|------|
| `BEECODEAI_RESOURCE_MONITOR_INTERVAL_MS` | 采样间隔 | 3000ms | 最小 1000ms |
| `BEECODEAI_CPU_SUSTAINED_WINDOW_MS` | CPU 持续满载判定窗口 | 15000ms | |
| `BEECODEAI_CIRCUIT_BREAKER_GRACE_MS` | interrupt → kill 等待时间 | 5000ms | |
| `BEECODEAI_CPU_THROTTLE_RATIO_THRESHOLD` | CPU 限流比例阈值 | 0.5 | 即 50% 的调度周期被限流 |
| `BEECODEAI_CPU_OUTPUT_STALL_MS` | CPU 输出停滞判定阈值 | 120000ms (2min) | session 无输出超此时间视为停滞 |
| `BEECODEAI_CPU_HIGH_FREQ_APPEND_RATE` | CPU 高频输出阈值 (events/s) | 100 | |

### StallDetector 参数

| 环境变量 | 含义 | 默认值 | 说明 |
|----------|------|--------|------|
| `BEECODEAI_STALL_DETECTOR_INTERVAL_MS` | 采样间隔 | 30000ms | |
| `BEECODEAI_STALL_DETECTOR_MIN_TURN_AGE_MS` | turn 最小运行时长 | 600000ms (10min) | |
| `BEECODEAI_STALL_DETECTOR_CPU_HOT_PERCENT` | CPU hot 判定阈值（单核百分比） | 80% | |
| `BEECODEAI_STALL_DETECTOR_IO_IDLE_BPS` | IO idle 阈值 (bytes/s) | 10000 | |
| `BEECODEAI_STALL_DETECTOR_SPAM_RATE` | spam 输出速率阈值 (events/s) | 100 | |
| `BEECODEAI_STALL_DETECTOR_SPAM_HOT_WINDOW_MS` | spam-hot 窗口 | 180000ms (3min) | |
| `BEECODEAI_STALL_DETECTOR_SPAM_HOT_MAX_STRIKES` | spam-hot max strikes | 2 | |
| `BEECODEAI_STALL_DETECTOR_SPAM_HOT_AUTO_KILL` | spam-hot auto-kill 开关 | 0 (关闭) | |
| `BEECODEAI_STALL_DETECTOR_QUIET_HOT_OUTPUT_STALL_MS` | quiet-hot 输出停滞窗口 | 600000ms (10min) | |
| `BEECODEAI_STALL_DETECTOR_QUIET_HOT_MAX_STRIKES` | quiet-hot max strikes | 3 | |
| `BEECODEAI_STALL_DETECTOR_QUIET_IDLE_WINDOW_MS` | quiet-idle 窗口 | 900000ms (15min) | |
| `BEECODEAI_STALL_DETECTOR_QUIET_IDLE_COOLDOWN_MS` | quiet-idle cooldown | 900000ms (15min) | |
| `BEECODEAI_STALL_DETECTOR_GRACE_MS` | StallDetector grace | 30000ms | |

### 其他参数

| 环境变量 | 含义 | 默认值 | 说明 |
|----------|------|--------|------|
| `BEECODEAI_DISABLE_RESOURCE_GUARD` | 禁用资源管控 | 未设置 | 设为 `1` 强制降级为 Noop |
| `BEECODEAI_SESSION_CLOSE_GRACE_MS` | close 等待 SDK 超时 | 3000ms | 超时后强制执行 cgroup.kill |

## API 使用

### `daemon/resource` — 查看资源状态

```
POST /api/daemon/resource
```

返回全局隔离状态、daemon 级 PSI/限额、所有活跃 session 的资源指标（CPU 核数/内存/IO/进程数/熔断状态）。

### `session/close` — 关闭 session（优雅 + 强制释放）

```
POST /api/session/close { id: "<session-id>" }
```

执行优雅关闭 → 等待 SDK 响应（最多 `BEECODEAI_SESSION_CLOSE_GRACE_MS` 毫秒）→ 超时或完成后执行 `cgroup.kill` 原子杀进程树 → `rmdir` 清理 cgroup。

## 故障处理

### 某 session 吃满 CPU/内存

1. 打开「系统」页查看 CPU/内存排行
2. 找到消耗异常的 session
3. 观察熔断徽章：
   - **已被压制**：系统正在处理，等待自动恢复
   - **无徽章但高消耗**：手动关闭（点 ✕）
4. 关闭后 cgroup 自动清理，资源立即释放

### daemon 整体资源紧张

1. 查看 `daemon/resource` 的 `guard.status`（内存/IO PSI）
2. 若 PSI warning/critical，系统会自动选 victim 进行熔断
3. 手动关闭部分不重要的 session 释放空间

### Noop 降级

若 API 返回 `isolation: 'noop'`，说明 cgroup v2 不可用。前端会显示「未隔离」标注。需检查：
- 是否 Linux 系统
- cgroup v2 是否启用（`/sys/fs/cgroup/cgroup.controllers` 存在）
- systemd unit 是否配置 `Delegate=yes`

## 调优建议

- **CPU 配额偏紧**：增大 `BEECODEAI_SESSION_CPU_QUOTA_PERCENT`（默认 50%）
- **熔断太激进**：增大 `BEECODEAI_CPU_SUSTAINED_WINDOW_MS` 或 `BEECODEAI_CIRCUIT_BREAKER_GRACE_MS`
- **内存 OOM 频繁**：增大 `BEECODEAI_SESSION_MEMORY_MAX_PERCENT`
- **开发调试**：`BEECODEAI_DISABLE_RESOURCE_GUARD=1` 完全关闭资源管控
