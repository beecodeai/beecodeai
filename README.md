# 艺爪编程 (beecodeai)

- 📝 [AI 编程控制系统 — 设计思路与实践](https://code.ezboti.com/notes/ai-coding-control-system)
- 🎬 [BeeCodeAI 演示视频](https://code.ezboti.com/2026-06-27/beecodeai-intro.mp4)

**指挥你的 AI 编程团队**：在手机上随时随地跟电脑上的 AI Agent 沟通。

- 手机上就能看到你的 AI Agent 在干活、发指令
- 不需要服务器，不需要云账号，数据不出你的设备


## 架构

手机 APP 通过局域网 WebSocket 直连电脑上的 daemon，由 daemon 驱动本地的 Claude Code Agent。

```
手机 APP  ──(局域网 IP + 端口 / WebSocket 直连)──▶  daemon (电脑上)
                                                    · AI Agent (Claude Code)
                                                    · 文件系统 / 命令执行 / 终端
```


## 仓库结构

这是一个 monorepo，包含两个独立可构建的组件：

| 组件 | 定位 | 技术 | 说明 |
|------|------|------|------|
| [`daemon`](./daemon) | 设备端守护进程 | TypeScript + Hono + claude-agent-sdk + SQLite | 在电脑上运行，驱动 AI Agent，对外提供 HTTP + WebSocket API |
| [`webapp`](./webapp) | 手机客户端 | React 19 + Capacitor + WebSocket | 打包成 Android APK，通过局域网连接 daemon |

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
