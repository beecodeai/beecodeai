# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队**: 在手机上跟电脑上的 AI Agent 随时随地沟通。

- 手机上就能看到你的 AI Agent 在干活、发指令
- 不需要服务器，不需要云账号，数据不出你的设备


## 产品

| 组件 | 定位 | 技术 |
|------|------|------|
| **daemon** | 设备端守护进程 | TypeScript + Hono + claude-agent-sdk |
| **app** | 手机客户端 | React + Capacitor + WebSocket |

现阶段只实现最核心部分，不需要做云端和 Web。


## 快速开始

需要 Node.js 24+。

```bash
npm ci
npm run dev          # 开发模式（自动重启）—— 仅用于代码开发调试
npm run build && npm start  # 生产模式
```

> ⚠️ `npm run dev` 用于本地代码开发。**验收测试请用 `npm run acceptance:server`**（隔离环境 + seed 数据 + Tailscale URL），见下方开发命令表。

daemon 监听 `0.0.0.0:9628`（dev 模式默认端口，见 `src/env-config.ts` 的 `DEV_PORT`）。可通过 `HOST` 环境变量调整绑定地址。

### Computer 控制面配置

Daemon 从数据目录下唯一的 `computer.json` 读取 Computer 身份与 Server 地址；配置非法时 listener 仍可启动，但不会发送 register，并在 `GET /api/status` 的 `computer_control` 中暴露 `configuration_error`。使用原子 CLI 入口写入配置：

```bash
beecodeai config set-computer \
  --computer-id '<Server 创建的 computer_id>' \
  --server-url 'https://server.example.com' \
  --listen-port 9690 \
  [--advertise-endpoint 'http://computer.tailnet.ts.net:9690']
```

`listen_port` 必须与本次进程实际绑定端口一致；运行中修改端口不会热迁移 listener，需按新端口重启。Daemon 在真实 listener ready 后才调用 Server `POST /api/daemon/computer/register`，Server 可立即反向调用 `POST /api/daemon/computer/health` 核对身份。`computer_id` 是 Server 生成的不透明身份，Daemon 不生成、不替换、不 trim。


## 开发命令

| 操作 | 命令 |
|------|------|
| 启动（dev）⚠️ | `npm run dev` |
| 构建 | `npm run build` |
| 类型检查 | `npm run typecheck` |
| Lint + Format | `npm run lint` |
| 自动修复 | `npm run lint:fix` |
| 单元测试 | `npm test` |
| 测试监听 | `npm run test:watch` |
| 验收测试（自动化） | `npm run acceptance:test` |
| 验收环境（手工） | `npm run acceptance:server` |
| 数据库迁移 | `npm run db:generate` && `npm run db:migrate` |

> ⚠️ `npm run dev` 仅用于本地代码开发调试。**验收测试/手工验证请用 `npm run acceptance:server`**，它会启动隔离的验收环境（独立 DB + seed 数据 + Tailscale URL），不会污染开发数据库。

完整命令见 `package.json` scripts。验收测试详细说明见 [tests/acceptance/README.md](tests/acceptance/README.md)。


## 项目结构

```
daemon/
├── src/
│   ├── index.ts             唯一进程入口与全局异常处理
│   ├── daemon.ts            Daemon composition 与生命周期编排
│   ├── daemon-process.ts    signal shutdown 与进程退出 wiring
│   ├── transport/           HTTP + WebSocket listener lifecycle
│   ├── runtime/             Runtime Registry 与 resource host
│   ├── legacy/              待后续移除的中心 scheduler/cleaner wiring
│   ├── app-builder.ts       Hono 路由表
│   ├── handlers/            模块化 RPC handler
│   ├── db/                  数据层（drizzle-orm + SQLite）
│   ├── session/             Session 生命周期管理
│   ├── services/            业务服务
│   ├── schemas/             Zod schema（运行时校验）
│   ├── wire/                Wire 协议类型
│   └── client/              SDK 客户端（e2e 测试用）
├── tests/                   单元测试 + e2e 测试
├── docs/                    设计文档 + 协议规范
├── drizzle/                 数据库迁移文件
```


## 架构

```
手机 APP
  │
  │ 局域网 IP + 端口 → WebSocket 直连
  │
  ▼
daemon (电脑上)
  · AI Agent (Claude Code)
  · 文件系统 / 命令执行 / 终端
```


## API 概览

所有 RPC 走 `POST /api/{module}/{action}`，请求体即参数对象，响应体即裸结果。

```
请求:  POST /api/{module}/{action}
       Content-Type: application/json
       X-Request-Id: <可选>

成功:  200  Body: <裸 result>
失败:  4xx/5xx  Body: { code: "PascalCase", message: "..." }
```

注册的模块和具体方法见 `src/router-setup.ts`，错误码见 `src/errors.ts`。

WebSocket 端点 `GET /ws/stream` 用于流式事件订阅。帧格式：
- Session 事件: `{ type: "session-event", event: StreamEvent }`
- Task 事件: `{ type: "task-event", event: TaskEvent }`
- RPC 响应: `{ type: "{method}-response", requestId, ok, result/error }`

详见协议规范。

### 健康检查

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/status` | 服务状态 |

### 任务管理 API

Repo / Task / Comment 相关 API 契约见 [docs/api-contract-task-driven.md](docs/api-contract-task-driven.md)。


## 统一环境配置

所有名称（数据目录、DB、服务名）由 `src/env-config.ts` 的 `DEPLOY_ENV` 常量统一控制：

| `DEPLOY_ENV` | 数据目录 | 服务名 | DB 文件 | 端口 |
|-------------|----------|--------|---------|------|
| `v6`（当前） | `~/.beecodeai-v6` | `beecodeai-daemon-v6` | `beecodeai-v6.db` | 9690 |
| `v5`（旧版） | `~/.beecodeai-v5` | `beecodeai-daemon-v5` | `beecodeai-v5.db` | 9689 |
| `v4`（旧版） | `~/.beecodeai-v4` | `beecodeai-daemon-v4` | `beecodeai-v4.db` | 9688 |
| `prod` | `~/.beecodeai` | `beecodeai-daemon` | `beecodeai.db` | 9688 |
| `dev`（默认） | `data/`（项目本地） | N/A | `beecodeai-dev.db` | 9628 |

- `prod` 无后缀（干净命名），`dev` 用项目本地路径（Secure by Default）
- **当前 v6**：`DEPLOY_ENV='v6'`、`DEPLOY_PORT=9690`，`daemon install` 生成 v6 独立服务；v5 保持运行且数据互不干扰
- `daemon run` 默认端口 `DEV_PORT`（9628），`daemon install` 默认 `DEPLOY_PORT`（9690）

## 部署

### 首次安装

生产环境使用 systemd，通过 CLI 一键安装：

```bash
# 安装并启动 systemd 服务（端口默认 DEPLOY_PORT=9690）
npx tsx src/cli/index.ts daemon install

# 常用操作
npx tsx src/cli/index.ts daemon status
npx tsx src/cli/index.ts daemon restart
npx tsx src/cli/index.ts daemon logs -f
npx tsx src/cli/index.ts daemon uninstall
```

| 端口 | 用途 |
|------|------|
| **9628** | 开发/测试（`daemon run` 默认，`DEV_PORT`） |
| **9690** | 生产 v6（`daemon install` 默认，`DEPLOY_PORT`） |
| **9689** | 生产 v5（旧版独立部署） |
| **9688** | 生产 v4（旧版独立部署） |

进程管理使用 `KillMode=control-group`，停止时自动清理所有子进程。

### 升级

daemon 升级流程：

> 以下命令假设项目已克隆到本地，先 `cd` 到项目目录。

```bash
cd /path/to/beecodeai/daemon
git pull
npx tsx src/cli/index.ts daemon install               # 重写 unit + daemon-reload + restart
npx tsx src/cli/index.ts daemon status                 # 确认在跑
npx tsx src/cli/index.ts daemon logs -n 50             # 必看：检查启动恢复/迁移/SDK spawn 有无报错
```

`daemon install` 内部已经 `restart`，直接拉起新代码。数据库迁移在启动时自动执行。

### 数据库与迁移

- **环境隔离（Secure by Default）**：`BEECODEAI_ENV` 不设时默认 `dev`（项目本地 `data/`），生产环境由 systemd 显式设为 `v4`/`v5`/`v6`/`prod`
  - **开发库**：`data/beecodeai-dev.db`（项目内 workdir-local，跨 worktree 隔离）
  - **生产库**：路径由 `DEPLOY_ENV` 决定（见上表），`BEECODEAI_ENV` 和 `DEPLOY_ENV` 保持一致
  - `BEECODEAI_DB_PATH` 可覆盖路径（测试用），dev 环境不允许指向任何 `~/.beecodeai*` 路径，会拒绝启动
- **迁移机制**：daemon 启动时自动跑 `drizzle-orm` 的 `migrate()`，按 `drizzle/meta/_journal.json` 顺序应用未执行的迁移
- **改 schema 流程**：改 `src/db/schema.ts` → `npm run db:generate` 生成迁移文件 → 提交 → 部署时 daemon 重启自动应用
- **`db:push` 仅用于本地探索**：直接把 schema 推到数据库、绕过迁移记录，**生产禁用**

### 旧库兼容

daemon 启动时检测到旧版数据库（有 `agents` 表）会自动把当前 baseline 标记为已应用，跳过建表，避免冲突。新库则会完整执行 baseline。



## Worker 登录环境与 Session CLI Context

- daemon 启动 Worker 的 login shell 时只传递登录必需白名单：`HOME`、`USER`、`LOGNAME`、`SHELL`、系统基础 `PATH`、`LANG` / `LANGUAGE` / `LC_*`。daemon 的部署配置和 session 身份不会进入 seed。
- login profile 加载完成后环境被视为用户可信配置；Worker 只前置 session wrappers 和 daemon `bin` 到 `PATH`，不再清除 `BEECODEAI_*`、`HOST` 或 `PORT`。因此 profile 主动设置 `BEECODEAI_ENV/DIR` 时，Worker 会使用对应数据目录；这是明确接受的信任边界。
- session 私有 `beecodeai` wrapper 通过隐藏的单个 `--session-context <base64url-json>` 参数传递当前 daemon loopback URL、agent ID 和 task ID。CLI 只在进程内保存 context，不写入环境变量，所以 `beecodeai heavy` 启动的业务进程不会继承 wrapper 控制面 context。
- 普通终端没有 session context：daemon 路由继续按 `BEECODEAI_PORT` → systemd → dev 默认端口发现；需要 agent/task 身份的写命令直接报错。`session list` 必须显式传 `--task-id`，或在 session wrapper 下使用 context task ID。

## Task 数据目录与 TTL 清理

每个 task 的运行数据集中在 task 数据根下，`{beecodeaiDir}` 由 `DEPLOY_ENV` 决定（见上表）：

```
{beecodeaiDir}/tasks/{taskId}/
  workdirs/{agentId}/               # daemon 管的 git/test clone workdir
  sessions/                         # session 消息 store（预留，路径由 task-paths 提供）
  credentials/{credentialId}.env    # task 共享凭证 env（0600）
  credentials/{credentialId}/       # task 共享凭证文件集合（0700）
    {filename}                      # 每个凭证文件（0600，原子写入）
```

- 路径由 `src/services/task-paths.ts` 的 `taskWorkdir` 等函数统一正向构造；CLI 不从目录结构反推 task/agent 身份。
- `local_path` 类型 repo 的 workdir 是用户目录，不在 `tasks/` 下，daemon 不移动、不删除。
- **close/reopen 不清理任何数据**；清理只由 TTL 清理器负责（`src/services/task-data-cleaner.ts`）：定期扫描 `closed_at + TTL < now` 的任务，删除整个 `tasks/{taskId}`。

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `BEECODEAI_TASK_DATA_TTL_MS` | 3 天 | closed task 数据保留时长；`0` = 禁用清理 |
| `BEECODEAI_TASK_DATA_CLEANUP_INTERVAL_MS` | 1 小时 | 清理器扫描间隔 |
| `BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED` | `true` | 默认将新 Task 根建为 Btrfs 子卷，并以 `sudo -n btrfs` 快速 TTL 删除；设为其他值可关闭；需 `/home` 为 Btrfs 且 daemon 用户可无交互 sudo |

## 附件上传

`beecodeai upload --file <path> --json` 支持单文件最大 **200 MiB**。上传使用 multipart 流式写盘，CLI 在交互终端显示字节进度；普通 API 与 WebSocket 请求仍维持 10 MiB 上限。

| 环境变量 | 默认 | 说明 |
|---|---:|---|
| `BEECODEAI_UPLOAD_MAX_BYTES` | `209715200` | 单个附件上限（字节）；超过上限返回 `PayloadTooLarge` 和 `max_bytes`，在重试前调整文件或服务配置。 |
| `BEECODEAI_UPLOAD_TTL_MS` | 24 小时 | 已完成但未被任务正文或评论引用的附件保留期；`0` = 禁用回收。清理前完整读取引用集合，任一读取/解析失败时整轮保留文件。 |

文件会先写入临时路径，成功后原子提交；连接中断、解析失败或超限时临时文件会被删除。CLI 与 Web 上传超时默认均为 10 分钟；超时/中断后可安全重新上传。附件服务面向可访问本机/LAN daemon 的受信任客户端，并不提供独立的用户级 ACL。


## 资源管控

daemon 通过 Linux cgroup v2 对每个 Agent Session 进行 CPU/内存/IO/进程数隔离，并具备自动熔断保护。

### 快速参考

| 操作 | 方式 |
|------|------|
| 查看资源状态 | `POST /api/daemon/resource` 或 前端「系统」页 |
| 手动关闭 session | 前端 ✕ 按钮（优雅关 + `cgroup.kill` 硬杀释放） |
| 禁用所有管控 | `BEECODEAI_DISABLE_RESOURCE_GUARD=1` |
| 调整 cgroup 限额/阈值 | 环境变量 |

资源快照同时返回普通磁盘容量、BTRFS Metadata runway（固定阈值：`<8 chunks` 预警、`<4 chunks` 阻断）和子卷数量。查询按需执行且有短超时，不会自动运行 balance/scrub；BTRFS 采集不可用时不会阻断业务。已关闭 Task 的数据默认保留 3 天。

### 熔断行为

| 维度 | 触发条件 | 动作 |
|------|---------|------|
| CPU | session CPU 满载 + 限流增长 + 输出停滞 | interrupt → strike ×3 → kill |
| 内存 | daemon 级 memory.pressure full avg10 ≥ 60 | 选 anon 最大 session → interrupt → kill |
| IO | daemon 级 io.pressure full avg10 ≥ 60 | 选 IO 最大 session → interrupt → kill |
| 进程 | pids.current / pids.max ≥ 90% | interrupt → kill |

完整配置项和调优指南见 [docs/resource-guard.md](docs/resource-guard.md)。


## 文档索引

### 协议规范

- [wire-protocol-v4.2.md](docs/wire-protocol-v4.2.md) — Wire 协议 v4.2（RPC 风格 + Session-scoped 长生命周期 Query）

### API 契约

- [api-contract-task-driven.md](docs/api-contract-task-driven.md) — Repo/Task/Comment 接口定义

### 架构设计

- [multi-runtime-architecture.md](docs/multi-runtime-architecture.md) — 多 Runtime 支持架构设计
- [resource-guard.md](docs/resource-guard.md) — 资源管控（cgroup v2）配置与调优

### 测试验收

- [tests/acceptance/README.md](tests/acceptance/README.md) — Runtime 验收测试（自动化 + 手工验收环境）
- [tests/manual/README.md](tests/manual/README.md) — OpenCode SDK 手动验证脚本
- `scripts/verify-*.ts` — Runtime / cgroup 集成验证脚本，详见各脚本头部注释

### 参考文档

- [claude-agent-sdk-docs.md](docs/claude-agent-sdk-docs.md) — Claude Agent SDK 文档索引

### 历史文档

- [multi-runtime-plan.md](docs/multi-runtime-plan.md) — ⚠️ 已废弃，不再更新

## License

[MIT](LICENSE)
