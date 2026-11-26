# 艺爪编程 (beecodeai)

**指挥你的 AI 编程团队。** 说清业务目标，AI 在你自己的电脑上把需求做成能用的结果；你不用懂编程，确认结果就行。

- **能做什么**：业务系统、现有系统改造、数据分析与自动化，也可以只改一个页面、修一个小功能。
- **你要做什么**：在手机或电脑上说清业务目标，以及怎样算做完；AI 跟你讨论需求、出方案，方案确认后动手实现。
- **怎么验收**：交付时 AI 会把这次做了什么、检查过什么、哪些还没做整理成一份验收说明；你照着确认就行，不需要自己动手检查。
- **代码和数据在哪**：都在你自己的设备上，不经过我们；一套服务器可以管多台电脑（家里的、公司的、云上的）。
- **支持什么编程引擎**：DeepSeek Harness、Claude Code、Codex、Pi Coding Agent 等，按你电脑上的环境选；模型也由你定。

官网：[code.ezboti.com](https://code.ezboti.com/) · 文档：[code.ezboti.com/docs](https://code.ezboti.com/docs/)

## 给谁用

- 想把 AI 真正用进业务流程的团队：业务人员直接提需求、确认结果，AI 负责实现和检查。
- 需要把代码和数据留在自己设备上的公司和个人：不接受把代码交给第三方云托管。
- 想在自己电脑上跑 AI 编程智能体、用手机远程跟进的开发者。

## 架构

客户端只连自托管的服务器，任务、会话、智能体、记忆、代码库、凭证等业务数据都在服务器上。要动手的事交给目标电脑上的接入器：接入器主动连服务器，接收任务并在本机执行，驱动本机编程引擎、Git、文件和资源隔离。

```
客户端（Android / Windows / 浏览器）
  │ HTTP / WebSocket（只连服务器）
  ▼
服务器（自托管）
  · 任务、会话、智能体、记忆、代码库、凭证等业务数据
  · 按电脑 / 会话分派任务
  │ 通过 WebSocket 连接下发（接入器主动连服务器）
  ▼
接入器 × N（每台电脑一个）
  · 编程引擎（DeepSeek Harness / Claude Code / Codex / Pi Coding Agent 等）
  · Git / 文件 / 终端 / 资源隔离
```

客户端不直连电脑，服务器也不主动连电脑；服务器不缓存执行结果，代码和任务工作目录始终在目标电脑上。模型请求只发往你配置的模型服务商，平台不中转。

## 运行要求

- **服务器**：一台常开的 Linux（常见发行版）、macOS 13+，或 Windows 上的 WSL2 Ubuntu。默认装法需要 Docker：受支持的 Linux 发行版由安装器自动安装；macOS 需要先装好并启动 Docker Desktop 或 OrbStack。也可以直接用 Android 主机版，把手机当服务器（不需要 Docker）。
- **客户端**：Android 8.0+；Windows 桌面客户端；iPhone / iPad 用浏览器访问服务器。
- **从源码开发**：Node.js 24 与 Bun 1.4.4（版本见 `.mise.toml`），另需 PostgreSQL 18。安装和使用不需要这些工具。

## 快速开始

### 1. 安装服务器

**在线安装**（Linux / macOS 13+；macOS 先装好 Docker Desktop 或 OrbStack）：

```bash
curl -fsSL https://code.ezboti.com/install.sh -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh
```

不需要 root 权限；只有安装 Docker（或 Docker 权限不足）和安装本机接入器时会用 sudo。装完会打印访问地址和登录码；打开地址，用登录码设置管理员密码。进入后按引导选择编程引擎、填写模型 API Key。

支持的发行版、参数与排障见 [`docs/server-install.md`](./docs/server-install.md)。

**离线包安装**：解压离线包，在包目录执行 `./install-quick.sh`；参数和在线安装一致，见 [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) §2。

### 2. 添加更多电脑（可选）

默认装法会在服务器所在电脑装好本机接入器，开箱即可用。需要把任务分到其他电脑时，在「电脑」页复制安装命令，在目标电脑执行；见 [`docs/deploy-daemon.md`](./docs/deploy-daemon.md)。

### 3. 安装客户端

- **Android / Windows**：打开[安装页](https://code.ezboti.com/install/)下载。
- **iPhone / iPad**：用浏览器打开服务器地址，不需要安装。
- **版本一致的安装包**：打开服务器的「帮助中心 → 下载安装包」获取。

## 数据与隐私

安装、服务器运行状态和客户端启动会请求官网，用于安装诊断、运行状态统计和客户端配置下发；任务、对话、代码和文件留在你自己的服务器上。

- **安装/升级**：上报安装结果、系统与版本、安装权限类型；不发送系统用户名。
- **服务器运行状态**：启动约 60 秒后及此后每 24 小时一次，只有数量和状态。可在「系统管理 → 运行统计」关闭；关闭后不再获取云端下发的编程引擎清单、兼容范围和接入器下载地址。高级用户也可以用环境变量 `BEECODEAI_SERVER_USAGE_STATS` 关闭（`false` / `0` / `off` / `no`），默认开启，界面设置优先于环境变量。
- **客户端启动**：上报启动状态，用于下发公告、联系方式和版本提示。

访问官网时使用网站统计。详见[隐私政策](https://code.ezboti.com/privacy/)。

## 仓库结构

monorepo，主要包含三个独立可构建的组件：

| 组件 | 定位 | 技术 |
|------|------|------|
| [`server`](./server) | 中心服务器 | TypeScript + Hono + PostgreSQL 18 |
| [`daemon`](./daemon) | 设备端接入器，驱动本机编程引擎与执行环境 | TypeScript + Hono + SQLite |
| [`webapp`](./webapp) | 客户端界面（Android / iOS / 浏览器） | React 19 + Capacitor |

各组件的安装、开发、构建、部署说明见各自目录下的 README。Windows 桌面客户端复用同一套界面，外壳源码在 [`daemon/desktop`](./daemon/desktop)（Tauri）。

## 开发

先读 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 安装依赖并启用 pre-commit hook；PostgreSQL、测试与提交审查约定见 [`docs/development.md`](./docs/development.md)。

```bash
# 安装依赖
(cd server && bun install --frozen-lockfile)
(cd daemon && bun install --frozen-lockfile)
npm --prefix webapp ci
npm --prefix deploy/acceptance ci

# 服务器（默认 http://localhost:9630；需要先准备 PostgreSQL 18，并设置 BEECODEAI_SERVER_DATABASE_URL）
(cd server && bun run dev)

# Webapp（默认 http://localhost:9380，/api 代理到 9630）
npm --prefix webapp run dev
```

接入器的开发配置见 [`daemon/README.md`](./daemon/README.md)。

## 正式构建

```bash
node deploy/build-all.mjs                    # 默认部署代号 prod
node deploy/build-all.mjs --deployment <代号>
```

正式发布构建需要 Android 签名等发布材料；只在本地开发或发布前验证时用非 prod 代号，细节见 [`docs/release-build.md`](./docs/release-build.md)。

## 文档

| 文档 | 内容 |
|------|------|
| [官网文档](https://code.ezboti.com/docs/) | 安装、开始使用、使用指南、部署与运维（面向用户） |
| [`docs/development.md`](./docs/development.md) | 开发环境、测试、提交与审查约定 |
| [`docs/architecture-decisions.md`](./docs/architecture-decisions.md) | 架构决策记录（ADR） |
| [`docs/http-api.md`](./docs/http-api.md) | 第一方 HTTP API 规范 |
| [`docs/deployment-runbook.md`](./docs/deployment-runbook.md) | 部署与运维手册 |
| [`docs/deploy-daemon.md`](./docs/deploy-daemon.md) | 接入器部署手册 |
| [`docs/release-build.md`](./docs/release-build.md) | 正式制品构建、打包与发布 |
| [`docs/gitea-integration.md`](./docs/gitea-integration.md) | Gitea 接入 |
| [`docs/android-app.md`](./docs/android-app.md) | 安卓客户端后台策略与 Tailscale 网络 |
| [`daemon/docs/`](./daemon/docs) | Session 生命周期、Message Store、资源管控、Runtime 接入 |

更多开发文档见 [`docs/`](./docs)。

## 支持与反馈

- **社区支持（免费）**：在 [Issues](https://github.com/beecodeai/beecodeai/issues) 报缺陷、提建议，在 [Discussions](https://github.com/beecodeai/beecodeai/discussions) 交流使用问题。
- **官方支持与定制**：企业部署、接入现有系统、定制开发属于商业服务，范围和费用另议；请通过[联系页](https://code.ezboti.com/contact/)联系我们。
- **安全问题**：不要公开提 issue，按 [`SECURITY.md`](./SECURITY.md) 私下报告。

这是一个自托管项目：我们不提供云托管服务，社区支持尽力而为，不承诺响应时间或 SLA。

## 参与贡献

欢迎提交 Issue、参与讨论和提交 PR。开发环境、pre-commit 门禁、提交规范与 DCO 见 [`CONTRIBUTING.md`](./CONTRIBUTING.md)；公开仓的 PR 由维护者在主库审查合并，请不要在公开仓直接合并。社区行为准则见 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)。

## License

[Apache-2.0](./LICENSE)。第三方组件与许可见 [`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md)，商标与产品名称说明见 [`NOTICE`](./NOTICE)。
