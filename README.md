# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队。** 说清楚要做什么，AI 在你自己的电脑上写代码、跑测试、提变更；你用手机或桌面看结果、做验收。

- 手机 / 桌面随时查看 Agent 在做什么，发指令、看 diff、合并变更
- 一套 Server 管理多台电脑（家里的、公司的、云上的），任务集中跟踪
- 完全自托管：代码和任务数据留在你自己的设备上，用哪个编程引擎、哪个模型由你定
- 支持 DeepSeek Harness、Claude Code、Codex、Pi 等编程引擎，按你电脑上的环境选择

官网：[code.ezboti.com](https://code.ezboti.com/) · 文档：[code.ezboti.com/docs](https://code.ezboti.com/docs/)

## 给谁用

- 想把 AI 真正用进业务流程的团队：业务人员说清目标，AI 在自己的电脑上实现，开发 / 运维负责部署和验收。
- 需要把代码和数据留在自己设备上的公司和个人：不接受把代码交给第三方云托管。
- 想远程指挥自己电脑上 Agent 的开发者。

## 架构

客户端只连接自托管的 Server；Server 持有中心业务事实，并通过 daemon 主动建立的反向 WebSocket 隧道把执行类操作路由到目标电脑；daemon 是单台电脑上的执行 owner，驱动本机 AI 编程引擎、Git、文件与资源隔离。

```
客户端（Android / Windows / 浏览器）
  │ HTTP / WebSocket（只连 Server）
  ▼
Server（自托管）
  · Task / Session / Agent / Memory / Repo / Credential 等中心数据
  · 按 Computer / Session 路由执行
  │ 调用经反向 WebSocket 隧道（HTTP/2；daemon 主动出站建立）
  ▼
daemon × N（每台电脑一个）
  · AI 编程引擎（DeepSeek Harness / Claude Code / Codex / Pi 等）
  · Git / 文件 / 终端 / 资源隔离
```

客户端不直连电脑，Server 不向电脑拨号；Server 不缓存执行结果，代码和任务工作目录始终在目标电脑上。模型请求只发往你配置的模型服务商，不经过我们的云。

## 运行要求

- **Server**：一台常开的 Linux（常见发行版）、macOS 13+，或 Windows 上的 WSL2 Ubuntu。默认装法需要 Docker：受支持的 Linux 发行版由安装器自动安装；macOS 需要先装好并启动 Docker Desktop 或 OrbStack。也可以直接用 Android 主机版，把手机当 Server（不需要 Docker）。
- **客户端**：Android 8.0+；Windows 桌面客户端；iPhone / iPad 用浏览器访问 Server。
- **从源码开发**：Node.js 24 与 Bun 1.4.4（版本见 `.mise.toml`），另需 PostgreSQL 18。只安装和运行不需要这些工具。

## 快速开始

### 1. 安装 Server

**在线一键安装**（Linux / macOS 13+；macOS 先装好 Docker Desktop 或 OrbStack）：

```bash
curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh
```

不需要 root；只有安装 Docker（或 Docker 权限不足）和安装本机接入器时会用 sudo。装完会打印访问地址与登录码，打开地址用登录码给预创建的管理员设置密码。首次进入按引导选择编程引擎、填写模型 API Key。

支持的发行版、参数与排障见 [`docs/server-install.md`](./docs/server-install.md)。

**离线包安装**：解压发行包，在包目录执行 `./install-quick.sh`；参数和在线安装一致，见 [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) §2。

### 2. 添加更多电脑（可选）

默认装法会在 Server 所在电脑装好本机接入器，开箱即可用。需要把任务分到其他电脑时，在「电脑」页复制安装命令，在目标电脑执行；见 [`docs/deploy-daemon.md`](./docs/deploy-daemon.md)。

### 3. 安装客户端

- **Android / Windows**：打开[安装页](https://code.ezboti.com/install/)下载。
- **iPhone / iPad**：用浏览器打开 Server 地址，不需要安装。
- 需要与当前 Server 完全同版本的安装包：打开 Server 的「帮助中心 → 下载安装包」。

## 仓库结构

monorepo，主要包含三个独立可构建的组件：

| 组件 | 定位 | 技术 |
|------|------|------|
| [`server`](./server) | 中心服务器 | TypeScript + Hono + PostgreSQL 18 |
| [`daemon`](./daemon) | 设备端接入器，驱动本机 AI 引擎与执行环境 | TypeScript + Hono + SQLite |
| [`webapp`](./webapp) | 客户端界面（Android / iOS / 浏览器） | React 19 + Capacitor |

各组件的安装、开发、构建、部署说明见各自目录下的 README。Windows 桌面客户端复用同一套界面，外壳源码在 [`daemon/desktop`](./daemon/desktop)（Tauri）。

## 开发

先读 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 安装依赖并启用 pre-commit hook；PostgreSQL、测试与送审约定见 [`docs/development.md`](./docs/development.md)。

```bash
# 安装依赖
(cd server && bun install --frozen-lockfile)
(cd daemon && bun install --frozen-lockfile)
npm --prefix webapp ci
npm --prefix deploy/acceptance ci

# Server（默认 http://localhost:9630；需要先准备 PostgreSQL 18，并设置 BEECODEAI_SERVER_DATABASE_URL）
(cd server && bun run dev)

# Webapp（默认 http://localhost:9380，/api 代理到 9630）
npm --prefix webapp run dev
```

daemon 的开发配置见 [`daemon/README.md`](./daemon/README.md)。

## 正式构建

```bash
node deploy/build-all.mjs                    # 默认部署代号 prod
node deploy/build-all.mjs --deployment <代号>
```

正式发布构建需要 Android 签名等凭证；只在本地开发或验收时用非 prod 代号，细节见 [`docs/release-build.md`](./docs/release-build.md)。

## 文档

| 文档 | 内容 |
|------|------|
| [官网文档](https://code.ezboti.com/docs/) | 安装、开始使用、使用指南、部署与运维（面向用户） |
| [`docs/development.md`](./docs/development.md) | 开发环境、测试、提交与送审约定 |
| [`docs/architecture-decisions.md`](./docs/architecture-decisions.md) | 架构决策记录（ADR） |
| [`docs/http-api.md`](./docs/http-api.md) | 第一方 HTTP API 规范 |
| [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) | 部署与运维手册 |
| [`docs/deploy-daemon.md`](./docs/deploy-daemon.md) | Daemon 部署手册 |
| [`docs/release-build.md`](./docs/release-build.md) | 正式制品构建、打包与发布 |
| [`docs/gitea-integration.md`](./docs/gitea-integration.md) | Gitea 接入 |
| [`docs/android-app.md`](./docs/android-app.md) | 安卓客户端后台策略与 Tailscale 网络 |
| [`daemon/docs/`](./daemon/docs) | Session 生命周期、Message Store、资源管控、Runtime 接入 |

更多开发文档见 [`docs/`](./docs)。

## 支持与反馈

- **社区支持（免费）**：在 [Issues](https://github.com/beecodeai/beecodeai/issues) 报缺陷、提建议，在 [Discussions](https://github.com/beecodeai/beecodeai/discussions) 交流使用问题。
- **官方支持与定制**：企业部署、接入现有系统、定制开发属于商业服务，范围和费用另议；请通过[联系页](https://code.ezboti.com/contact/)找我们。
- **安全问题**：不要公开提 issue，按 [`SECURITY.md`](./SECURITY.md) 私下报告。

这是一个自托管项目：我们不提供云托管服务，社区支持尽力而为，不承诺响应时间或 SLA。

## 参与贡献

欢迎提 Issue、参与讨论和提交 PR。开发环境、pre-commit 门禁、提交规范与 DCO 见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)；公开仓的 PR 由维护者搬进主库合并，请不要在公开仓直接合并。社区行为准则见 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)。

## License

[Apache-2.0](./LICENSE)。第三方组件与许可见 [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md)，商标与产品名称说明见 [`NOTICE`](./NOTICE)。
