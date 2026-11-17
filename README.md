# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队**：在手机上随时随地跟电脑上的 AI Agent 沟通。

- 手机上实时看到 AI Agent 在干什么，随时发指令、看 diff、合并 PR
- 一套 Server 管理多台电脑（家里的、公司的、云上的），任务集中跟踪
- 完全自托管：Server 跑在你自己的电脑主机上，没有云服务，业务数据留在你自己的设备上；调用云端模型时只有 AI 推理内容会出网

## 架构

三层组成：手机 APP 只连接自托管的 Server；Server 持有中心业务事实（Task / Session / Agent / Memory 等），并把执行类操作路由到目标电脑；daemon 是单台电脑上的执行 owner，驱动本机 AI Agent、Git、文件与资源隔离。

```
手机 APP ──HTTP / WebSocket──▶ Server（自托管）
                                 · Task / Session / Agent / Memory 等中心数据
                                 · 按 Computer / Session 路由执行
                                      │ 单次直连调用
                                      ▼
                               电脑 daemon × N
                                 · AI Agent (Claude Code)
                                 · Git / 文件 / 终端 / 资源隔离
```

APP 不直连电脑；Server 不缓存执行结果，执行事实始终在目标电脑上。

## 环境要求

- **Node.js 24**（webapp 与仓库级构建工具）
- **Bun**（Server、daemon 的开发、测试与构建；版本见 `.mise.toml`）

## 快速开始

三步把整套系统跑起来：

1. **起 Server**：两种安装方式，都不需要 root（只有自动装 Docker 与安装本机守护进程会用 sudo）。
   - **在线一键安装**（Ubuntu/Debian/CentOS 系、macOS）：`curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh`，一页命令见 [`docs/server-install.md`](./docs/server-install.md)
   - **离线包安装**：解压发行包后跑包内的 `./install-quick.sh`，见 [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) §2

   两种方式都会在装完时打印访问地址与登录码，用登录码给预创建的管理员设置密码（默认 http://localhost:9630）。开发形态见 [`server/README.md`](./server/README.md)
2. **在其他电脑上安装 daemon**：在 webapp 安装面板复制一行命令，或下载对应平台正式包安装，见 [`docs/release-build.md`](./docs/release-build.md)
3. **手机安装 APP**：APK 打包见 [`webapp/README.md`](./webapp/README.md)；打开后填入 Server 地址即可使用

只改代码的开发流程见下面的「开发」。

## 仓库结构

monorepo，包含三个独立可构建的组件：

| 组件 | 定位 | 技术 |
|------|------|------|
| [`server`](./server) | 中心服务器 | TypeScript + Hono + PostgreSQL 18 |
| [`daemon`](./daemon) | 设备端守护进程 | TypeScript + Hono + claude-agent-sdk + SQLite |
| [`webapp`](./webapp) | 手机客户端（Android APK） | React 19 + Capacitor |

各组件的安装、开发、构建、部署说明见各自目录下的 README。

## 正式构建

```bash
node deploy/build-all.mjs                 # 开源默认部署代号 oss
node deploy/build-all.mjs --deployment <代号>
```

全量与分别构建、最终文件名及三平台安装方式见 [`docs/release-build.md`](./docs/release-build.md)。

## 开发

本地开发三件套：先启动 `server`，再把 `daemon` 注册到 Server，最后 `webapp` 填入 Server 地址连接：

```bash
# 终端 1：Server
cd server && bun install --frozen-lockfile && bun run dev

# 终端 2：daemon
cd daemon && bun install --frozen-lockfile && BEECODEAI_ENV=dev bun run dev:configure -- \\
  --computer-id '<Server 分配的 computer_id>' \\
  --server-url 'http://server.tailnet-name.ts.net:9630' && bun run dev

# 终端 3：webapp
cd webapp && npm install --include=dev && npm run dev
```

详细流程见各组件 README。测试环境、提交惯例与开发约定见 [docs/development.md](./docs/development.md)；架构决策记录（ADR）见 [docs/architecture-decisions.md](./docs/architecture-decisions.md)。

## 文档

| 文档 | 内容 |
|------|------|
| [`docs/architecture-decisions.md`](./docs/architecture-decisions.md) | 架构决策记录（ADR） |
| [`docs/development.md`](./docs/development.md) | 测试、提交与送审约定 |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | 如何贡献：开发环境、hook、提交规范与 DCO |
| [`SECURITY.md`](./SECURITY.md) | 漏洞报告渠道 |
| [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) | 社区行为准则 |
| [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md) | 第三方组件与许可 |
| [`docs/http-api.md`](./docs/http-api.md) | 第一方 HTTP API 规范 |
| [`docs/release-build.md`](./docs/release-build.md) | 正式制品构建、打包与发布 |
| [`docs/android-app.md`](./docs/android-app.md) | 安卓客户端后台策略与 Tailscale 网络 |
| [`docs/deploy-daemon.md`](./docs/deploy-daemon.md) | Daemon 部署手册 |
| [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) | 部署与运维手册 |
| [`docs/acceptance-runtime.md`](./docs/acceptance-runtime.md) | Runtime 验收 runbook |
| [`docs/gitea-integration.md`](./docs/gitea-integration.md) | Gitea 接入 |
| [`docs/prototype-design.md`](./docs/prototype-design.md) | 原型设计规范（真实 webapp POC） |
| [`docs/ui-mockup.md`](./docs/ui-mockup.md) | UI 设计对比图工作流（截图/图标/token 技术细节） |
| [`docs/logo/README.md`](./docs/logo/README.md) | 品牌标志与资产 |
| [`daemon/docs/`](./daemon/docs) | Session 生命周期、Message Store、资源管控、Runtime 接入 |

各组件的安装、开发与构建见 [server](./server/README.md)、[daemon](./daemon/README.md)、[webapp](./webapp/README.md) 的 README。

## 参与贡献

欢迎贡献：开发环境、pre-commit 门禁与提交规范见 [CONTRIBUTING.md](./CONTRIBUTING.md)；漏洞报告见 [SECURITY.md](./SECURITY.md)；社区行为准则见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

## License

[Apache-2.0](./LICENSE)
