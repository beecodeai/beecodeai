# BeeCodeAI Daemon

BeeCodeAI Daemon 是单台 Computer 上的执行 owner。它持有本机 workdir、Runtime Worker、资源隔离、Message Store 和三列 continuation checkpoint；Computer、Agent、Repo、Task、Event、Session 产品状态及权限关系由 Server 持有。

Daemon 不提供 APP/中心 CRUD、全局事件 WebSocket、附件代理或 legacy fallback。Agent CLI 的 Task/Comment/Memory/Collection/中心附件等业务命令直连 Server；本机 Runtime、Session 进程、Git 状态、资源与 heavy 命令直连 Daemon。

## 环境与启动

需要 Node.js 24。

```bash
npm ci
npm run build
npm start
```

开发入口：

```bash
npm run dev
```

默认监听 `0.0.0.0:9628`。`HOST`、`PORT` 可覆盖 listener；`BEECODEAI_ENV` 选择隔离的数据目录，`BEECODEAI_DIR` 仅用于明确的数据目录覆盖。

Computer 身份和 Server 地址只从数据目录的 `computer.json` 读取：

```bash
beecodeai config set-computer \
  --computer-id '<Server 分配的 computer_id>' \
  --server-url 'https://server.example.com' \
  --listen-port 9690 \
  --advertise-endpoint 'http://computer.tailnet.ts.net:9690'
```

listener ready 后 Daemon 调用 Server `POST /api/daemon/computer/register`。Daemon 不生成 Computer、Task 或 Session 产品 ID。

## API

Daemon 主 listener 只接受固定 `POST /api/...` execution routes。唯一清单见 `src/wire/methods.ts`，路由注册见 `src/router-setup.ts`；表外路径返回 404/MethodNotFound。

主要分组：

- `/api/daemon/computer/health`
- `/api/daemon/session/*`：ensure、stop、status、events-available、messages、messages-stream、interrupt、close、abandon、cleanup、git-status、context-usage
- `/api/daemon/runtime/*`：models、resource、runtime-info、usage、provider-self-test、agent-self-test
- `/api/daemon/heavy/*`：start、list、stop
- `/api/daemon/pull-request/{view,merge}`：仅供 Server 调用的瞬时本机 workdir 执行，不保存 PR 产品事实
- `/api/runtimeWorker/*`：Runtime Worker 回调

Message 正文只通过 HTTP page 与 SSE replay→live 暴露：

```text
POST /api/daemon/session/messages
POST /api/daemon/session/messages-stream
```

显式附件 upload/get/download/delete 由 CLI 或 Server 直连 Server。Daemon 仅在 Session catch-up/materialize 时下载当前 prompt 所需附件到 Session 隔离路径，不提供附件 HTTP proxy。

## 持久化

Daemon SQLite 业务 schema 只包含：

```text
session_checkpoints(session_id, runtime_session_id, last_consumed_event_id)
```

Message Store 使用每 Session 既有独立 schema。Daemon 不保存 Task membership、desired/last-status 投影、中心 Session 行或附件正文副本。

fresh install 运行 checkpoint-only migration。升级时只有与冻结旧 Daemon schema 完全一致、且所有旧中心表为空的数据库可在单事务内 reset；同名异构、未知对象、非空旧表或错误 checkpoint DDL 均 fail closed。

## systemd

```bash
beecodeai daemon install --port 9690
beecodeai daemon start
beecodeai daemon status
beecodeai daemon logs -f
```

安装器生成的 unit 使用同一个 `daemon run` 入口、固定 Node/tsx 绝对路径和资源限制。卸载：

```bash
beecodeai daemon uninstall
```

## 开发与验证

```bash
npm test
npm run test:all
npm run lint
npm run typecheck
npm run build
npm run db:check
```

`db:check` 在隔离临时目录重新生成 migration 并与当前 `drizzle/` 逐文件比较，不依赖 Git merge-base。

Runtime/Worker、cgroup、resume 和 Message Store 的专项 verifier 见 `package.json` 的 `verify:*` scripts。资源隔离说明见 [docs/resource-guard.md](docs/resource-guard.md)，Message Store 说明见 [docs/message-store.md](docs/message-store.md)。
