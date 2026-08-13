# 艺爪编程 (BeeCodeAI)

BeeCodeAI 是多 Computer 的 AI 编程控制系统：APP 与 Agent CLI 连接中心 Server，Server 持有 Computer、Agent、Repo、Task、Event、Session 等产品事实；每台 Computer 上的 Daemon 只负责本机 workdir、Runtime Worker、资源与 Message Store 执行。

```text
APP ──HTTP / product event relay──▶ Server ──POST /api/daemon/*──▶ Daemon
Agent CLI ──中心业务命令──────────▶ Server
Agent CLI ──本机执行命令────────────────────────────────────────▶ Daemon
Daemon ──register / context / catch-up / attachment────────────▶ Server
Runtime Worker ──loopback callback─────────────────────────────▶ Daemon
```

Daemon 不代理中心业务 API，不保存第二份产品事实，也不提供 APP 事件长连接。Session Message 由 Server 通过 Daemon HTTP page / POST SSE relay。

## 仓库结构

| 组件 | 定位 | 说明 |
|---|---|---|
| [`daemon`](./daemon) | Computer 本机执行服务 | TypeScript、Hono、SQLite、managed Runtime Worker |
| [`webapp`](./webapp) | 手机客户端 | React 19、Capacitor；产品请求连接 Server |
| `docs/proposals/` | 架构与实施提案 | 多 Computer 唯一架构依据见 `beecodeai-web_165.md` |

## Daemon 开发

需要 Node.js 24：

```bash
cd daemon
npm ci
npm run dev
```

生产构建与质量门禁：

```bash
npm run build
npm test
npm run test:all
npm run lint
npm run typecheck
npm run db:check
```

Daemon 的安装、Computer 配置、最终 route allowlist、HTTP/SSE Message 与 checkpoint 说明见 [`daemon/README.md`](./daemon/README.md)。

## Webapp 开发

```bash
cd webapp
npm install --include=dev
npm run dev
```

## License

[MIT](./LICENSE)
