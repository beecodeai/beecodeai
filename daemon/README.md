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
npm run dev          # 开发模式（自动重启）
npm run build && npm start  # 生产模式
```

daemon 监听 `0.0.0.0:9628`，通过 `PORT` 和 `HOST` 环境变量调整。


## 开发命令

| 操作 | 命令 |
|------|------|
| 启动（dev） | `npm run dev` |
| 构建 | `npm run build` |
| 类型检查 | `npm run typecheck` |
| Lint + Format | `npm run lint` |
| 自动修复 | `npm run lint:fix` |
| 单元测试 | `npm test` |
| 测试监听 | `npm run test:watch` |
| 数据库迁移 | `npm run db:generate` && `npm run db:migrate` |

完整命令见 `package.json` scripts。


## 项目结构

```
daemon/
├── src/
│   ├── server.ts            HTTP + WebSocket 服务器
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


## 部署

### 首次安装

生产环境使用 systemd，通过 CLI 一键安装：

```bash
# 安装并启动 systemd 服务（默认端口 9688）
npx tsx src/cli/index.ts daemon install --port 9688

# 常用操作
npx tsx src/cli/index.ts daemon status
npx tsx src/cli/index.ts daemon restart
npx tsx src/cli/index.ts daemon logs -f
npx tsx src/cli/index.ts daemon uninstall
```

| 端口 | 用途 |
|------|------|
| **9628** | 开发/测试（`daemon run` 默认） |
| **9688** | 生产（`daemon install` 默认） |

进程管理使用 `KillMode=control-group`，停止时自动清理所有子进程。

### 升级

daemon 升级流程：

> 以下命令假设项目已克隆到本地，先 `cd` 到项目目录。

```bash
cd /path/to/beecodeai/daemon
git pull
npx tsx src/cli/index.ts daemon install --port 9688    # 重写 unit + daemon-reload + restart
npx tsx src/cli/index.ts daemon status                 # 确认在跑
npx tsx src/cli/index.ts daemon logs -n 50             # 必看：检查启动恢复/迁移/SDK spawn 有无报错
```

`daemon install` 内部已经 `restart`，会直接拉起新代码，不需要再单独 `restart`。

**数据库迁移在 daemon 启动时自动执行**（见下节），不需要手动跑 `db:migrate`。

### 数据库与迁移

- **环境隔离（Secure by Default）**：`BEECODEAI_ENV` 默认 `dev`（安全本地），其他环境由 systemd 显式设置
  - **开发库**：`data/beecodeai-dev.db`（项目内 workdir-local，跨 worktree 隔离）
  - **生产库**：`~/.beecodeai-{env}/beecodeai-{env}.db`（systemd 自动设 `BEECODEAI_ENV=v4`/`v5`）；`prod` 环境无后缀 → `~/.beecodeai/beecodeai.db`
  - `BEECODEAI_DB_PATH` 可覆盖路径（测试用），dev 环境不允许指向任何 `~/.beecodeai*` 路径，会拒绝启动
  - 首次开发时从生产拷贝数据：`cp ~/.beecodeai-v4/beecodeai-v4.db data/beecodeai-dev.db`
- **迁移机制**：daemon 启动时自动跑 `drizzle-orm` 的 `migrate()`，按 `drizzle/meta/_journal.json` 顺序应用未执行的迁移
- **改 schema 流程**：改 `src/db/schema.ts` → `npm run db:generate` 生成迁移文件（自动更新 journal + snapshot）→ 提交 → 部署时 daemon 重启自动应用
- **`db:push` 仅用于本地探索**：直接把 schema 推到数据库、绕过迁移记录，**生产禁用**（曾导致迁移元数据和实际 schema 脱节）

### 旧库兼容

daemon 启动时检测到旧版数据库（有 `agents` 表）会自动把当前 baseline 标记为已应用，跳过建表，避免冲突。新库则会完整执行 baseline。


## 文档索引

### 协议规范

- [wire-protocol-v4.2.md](docs/wire-protocol-v4.2.md) — Wire 协议 v4.2（RPC 风格 + Session-scoped 长生命周期 Query）

### API 契约

- [api-contract-task-driven.md](docs/api-contract-task-driven.md) — Repo/Task/Comment 接口定义

### 参考文档

- [claude-agent-sdk-docs.md](docs/claude-agent-sdk-docs.md) — Claude Agent SDK 文档索引

## License

[MIT](LICENSE)
