# 艺爪编程 (beecodeai)

- 📝 [AI 编程控制系统 — 设计思路与实践](https://code.ezboti.com/notes/ai-coding-control-system)
- 🎬 [BeeCodeAI 演示视频](https://code.ezboti.com/2026-06-27/beecodeai-intro.mp4)

**指挥你的 AI 编程团队**：在手机上随时随地跟电脑上的 AI Agent 沟通。

- 手机上就能看到你的 AI Agent 在干活、发指令
- 通过自托管 BeeCodeAI Server 管理多台电脑与中心业务数据


## 架构

手机 APP 只连接 BeeCodeAI Server。Server 保存中心 Task、Session、Memory、Collection、Credential、Provider 与附件，并按明确的 Computer/Session 身份把 Runtime、Git、文件和资源等本机操作路由到目标电脑上的 daemon；Webapp 不直连 daemon，也没有失败 fallback。

```
手机 APP ── HTTP / WebSocket ──▶ BeeCodeAI Server ──▶ 目标电脑 daemon
                                  · 中心业务事实       · AI Runtime / Git / 文件 / 资源
```


## 仓库结构

这是一个 monorepo，包含两个独立可构建的组件：

| 组件 | 定位 | 技术 | 说明 |
|------|------|------|------|
| [`daemon`](./daemon) | 设备端守护进程 | TypeScript + Hono + claude-agent-sdk + SQLite | 在目标电脑上执行 Runtime、Git、文件与资源操作，由 Server 路由 |
| [`webapp`](./webapp) | 手机客户端 | React 19 + Capacitor + WebSocket | 打包成 Android APK，只连接 BeeCodeAI Server |

各组件的安装、开发、构建、部署说明见各自目录下的 README。
架构决策记录见 [docs/architecture-decisions.md](./docs/architecture-decisions.md)。


## 快速开始

需要 Node.js 24+。分别进入对应目录安装依赖并开发：

```bash
# daemon（默认监听 0.0.0.0:9628）
cd daemon
npm ci
npm run dev

# webapp
cd webapp
npm install --include=dev
npm run dev
```


## 下载 APK

不想自己打包，可直接从 [GitHub Releases](https://github.com/beecodeai/beecodeai/releases) 下载预编译的 Android APK；打包与安装说明见 [`webapp/README.md`](./webapp/README.md)。


## License

[MIT](./LICENSE)
