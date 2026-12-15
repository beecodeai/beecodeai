# 集成验证脚本

用真实 provider + 真实 runtime 验证 daemon 的错误处理对齐 Claude Agent SDK。
依赖 daemon DB（provider env）、codex/opencode CLI、真实 LLM API（消耗少量 token）。

## 第三方 SDK 兼容补丁

`package.json` 的 `postinstall` 会运行三个临时、精确版本锁定的兼容补丁。它们会修改安装后的 SDK 发布文件，因此依赖升级时必须重新核对上游行为；脚本会在版本或源码锚点不符时直接失败，不能静默跳过。

### `patch-qwen-sdk.mjs`

- 目标版本：`@qwen-code/sdk@0.1.8`；2026-08-29 复核时仍是官方 latest。
- 上游缺口：Windows npm 全局安装提供 `.cmd/.bat` shim，SDK 的 `shell:false` 启动路径不能直接执行；Daemon 能定位真实 `cli-entry.js`，但 SDK 会用宿主 `process.execPath` 启动普通 `.js`，而 Daemon 宿主是 Bun、外部 Qwen CLI 要求 Node。SDK README 记录了 `node:<cli.js>` 形式，0.1.8 发布代码却没有实现。
- 补丁行为：把 `node:<cli.js>` 解析为 `node` 命令和 JS 路径参数，不改变 Linux/macOS 的普通 executable 路径。
- 移除条件：官方 SDK 发布相同行为，并使用未修改的官方包通过 Windows 11 npm 全局 `.cmd/.bat` 启动 POC。

### `patch-opencode-sdk.mjs`

- 目标版本：`@opencode-ai/sdk@1.18.21`；2026-08-29 复核时的官方 latest `1.18.25` 仍有相同生成代码。
- 上游缺口：SSE abort handler 用同步 `try/catch` 包裹异步 `reader.cancel()`，接不住 rejected Promise；`reader.read()` 因主动 abort 抛错后仍进入连接 retry backoff。Bun 实测普通关闭多等待约 3 秒，异常 cancel rejection 会成为 unhandled rejection。
- 补丁行为：消费 `reader.cancel()` rejection，并在 AbortSignal 已取消时直接退出 retry 分支；不修改 Session API、事件内容或正常连接重试。
- 移除条件：官方 SDK 同时修复 cancel rejection 与 aborted retry，并使用未修改的官方包通过真实 V1 SSE close 回归。

### `patch-codebuddy-sdk.mjs`

- 目标版本：`@tencent-ai/agent-sdk@0.3.305`。
- 上游缺口：公开的 authenticate API 声明了五分钟超时，但发布实现没有把该超时传给进程 transport，也没有暴露取消信号；用户取消 OAuth 尝试后调用方无法关闭官方 CLI，logout 有同样的取消缺口。
- 补丁行为：保留 authenticate 自身的五分钟登录超时；给 authenticate/logout 接入调用方 `signal`，取消时关闭 CLI transport；logout 使用 transport 默认请求超时（60s）。不把 timeout 传给 transport——SDK 会因此给 CLI 传 CLI 不支持的 `--request-timeout-ms`。
- 另一处上游缺口：`lib/utils/type-guards.js` 的 `isMessage()` 用固定 type 白名单，未来新增的 regular message 会在 Session 之前被丢弃，raw 无法落库。补丁把它放宽为 `typeof message.type === 'string'`；control request 仍由 transport 单独处理。
- 移除条件：官方 SDK 支持登录超时与取消信号，且 `isMessage()` 不再丢弃未知 regular message；未修改的官方包通过真实 OAuth 与未知消息 transport 回归。

## 脚本

| 脚本 | 用途 |
|---|---|
| `verify-runtime-worker-sigkill.ts` | 九类受管 Runtime Worker 的 start/running/closing SIGKILL 清理验证 |
| `verify-runtime-worker-bootstrap.ts` | 通用 Worker bootstrap 与 cgroup attach 边界验证 |
| `verify-claude-worker-isolation.ts` | 两个并发 Claude Worker 的 provider/settings/MCP/workdir 隔离、独立 cgroup 与活跃 close 清理验证（确定性 loopback provider，不调用真实模型/网络）|
| `verify-claude-result.ts` | Claude SDK result 格式实测（normal/interrupt/badkey/badmodel），验证中断 vs API 错误的 subtype/terminal_reason/errors |
| `verify-deepseekharness-latest.ts` | 装 catalog 的 DSH 默认 spec 到临时 prefix，用 mock provider 断言规则真的到达模型请求（升级兼容性闸）|

### 夜间 Runtime / 模型验证器矩阵

夜间 job 跑 `deploy/ci/run-runtime-verifiers.mjs`，共 26 条：

- 9 个 Runtime 的 `*-worker-sigkill`（pi/claude/codex/codebuddy/opencode/mimocode/qwencode/goose/kimicode）；
- `pi-resume`（会话文件在 session-stores 里、任务目录回收后仍能恢复）与 `claude-worker-isolation`（两个并发 Worker 的 provider/settings/MCP/workdir 隔离 + 活跃 close 清理）；
- 模型网关 2 条（`verify:local-model-gateway`、`verify:codex-model-gateway`，进程内起产品网关接真实 provider，不需要本地网关服务）；
- DSH 四种协议（`dsh-anthropic` / `dsh-openai-chat` / `dsh-openai-responses` / `dsh-latest`）；
- goose 8 个变体（loopback、shell-read/write/failure/timeout/interrupt、edit、resume）；
- `worker-gate-concurrency`（24 并发 × 3 进程 cgroup 断言）。

DSH 的三条协议验证器在真实 provider 前面挂一层记录代理（`startDeepSeekHarnessMockProvider` 的 `forwardTo`）：
断言看 Runtime 实际发出去的请求（首轮输入、resume 后的历史、系统规则是否还在），不看模型有没有照指令复述——
真实模型的措辞波动不该把夜间门禁打红，但「上下文丢了 / 规则没带上」这类产品回归照样会失败。
依赖真实 provider 的验证器（`*-sigkill`、`pi-resume`、两条网关、三条 DSH 协议）失败时重试一次，第二次仍失败才判红；
日志用 `RETRIED` 标出「重试后通过」，重试不掩盖持续失败。

`verify:pi-worker-bootstrap` 已在 `--nightly` 阶段跑，矩阵不重复。每条验证器跑在独立的 delegated systemd unit 里，cgroup root
指向 unit 自身（普通进程里指自建 root 会 EACCES）；本地复跑先
`set -a; . ~/.beecodeai-ci/acceptance.env; set +a`，再执行该脚本（`--only <id>` 单跑，`--list` 列出 id，`--doctor` 打印各 Runtime 版本）。每条验证器启动前会
校验对应 Runtime 二进制存在并打印版本，缺失直接判失败。

保留在脚本 `KNOWN_FAILING`、不进矩阵的一条（需 macOS 真机才能确认，负责人决定记为手工、接受该限制）：

- `verify:goose-terminal-sigkill`：goose 1.63 把 Bash 工具命令放进新的进程组（实测 command pgid 283018 !== Worker pgid 282770），验证器的 PGID 断言失败。Linux 侧 session cgroup 仍能兜住清理；macOS 的 PGID scope 是否会漏杀要 macOS 真机才能确认，按负责人决定接受为已知限制，不在本任务修。

### Heavy 执行环境验收（VM 内跑）

`verify:heavy-environment` 验的是**装好并在运行的部署**（工作区里的 `dist/production` 二进制会被 `daemon status` 拒绝），
所以它跟着 VM 验收一起跑（夜间 `ci-host.yml` 的 `package-build` 用刚构建的包自动起 VM；手工见
`deploy/acceptance/vm-desktop-upgrade/run.sh`）：装完 daemon 后执行第 G 步，
用 `--ssh` 把同一个脚本送进 VM，断言与本地运行完全同一份（cwd/argv/env 透传、session wrapper 剥离、
exec 拒绝可见、stop 回收整棵进程树、CLI 与 daemon buildId 一致）。证据落在 `G-heavy-environment.txt`。

本地直接复跑需要一台已装好 daemon 并带真实 session context 的机器：
`bun scripts/verify-heavy-environment.ts [--ssh user@host --binary <部署内 CLI>] --session-context <base64url>`。

### 未进 CI 的手工入口（何时必须跑）

这些入口需要 CI runner 不具备的前置，保留手工执行；改动落在对应面时必须跑，并在任务评论贴原始输出。

| 入口 | 前置 | 什么时候必须跑 |
|---|---|---|
| `verify:goose-terminal-sigkill` | macOS 真机（确认 PGID scope 是否会漏杀；Linux 已有 session cgroup 兜底） | 改 goose shell 工具时手工跑；已接受为已知限制，不阻塞夜间 |
| `test:unit` / `test:integration` | 无（`test:full` 的子集） | 只做分层调试；不作为第二次 CI 执行 |
| `acceptance:ios`（webapp） | 真实 iOS 设备 + Appium | 改 iOS App / WebView 行为时（见 `docs/development.md`） |
| `acceptance:local`（webapp） | 本机验收环境 | 需要预置真实 daemon 电脑的 UI 验收时；它是环境启动器，不是测试用例 |

新增 `verify:*` 入口时，先决定它进夜间（`deploy/test-metrics-nightly.mjs`）还是写进本表；同一批测试不要新增加别名入口。

### 手工诊断脚本（非门禁）

以下脚本不进 `package.json`，需手工运行，用于部署后环境验收或链路诊断：

| 脚本 | 用途 |
|---|---|
| `verify-resource-guard.ts` | ResourceGuard 端到端验证（cgroup 创建/限制/统计/kill/清理全链路），可作长期回归资产与部署后验收 |
| `test-midturn-injection.ts` | Claude mid-turn 注入诊断（AsyncIterable → SDK stdin → CLI 实时注入链路），观察性诊断，无自动通过/失败 |

## 用法

```bash
# 正常 Worker 生命周期统一走产品化 L2（旧的 script 版 worker 验证主体已按 Boss 要求删除）
beecodeai daemon verify-runtime --runtime opencode --provider-config /secure/provider.json
beecodeai daemon verify-runtime --runtime codex --provider-config /secure/provider.json

# Worker/SIGKILL 清理等专项入口保留
bun run verify:pi-worker-resume
bun run verify:pi-worker-sigkill
bun run verify:codex-worker-sigkill

# claude result 格式（4 场景，直接调 claude-agent-sdk）
npx tsx scripts/verify-claude-result.ts normal
npx tsx scripts/verify-claude-result.ts interrupt
npx tsx scripts/verify-claude-result.ts badkey
npx tsx scripts/verify-claude-result.ts badmodel

# DSH 升级兼容性：默认测 npm next（daemon 安装通道），也可指定 latest/alpha
bun run verify:deepseekharness-latest
DSH_VERIFY_SPEC=@deepseek-ai/dsh@latest bun run verify:deepseekharness-latest

# Claude 并发隔离：确定性 loopback provider + cgroup 强断言
# 缺 RUNTIME_WORKER_VERIFY_CGROUP_ROOT 时明确失败并标记 cgroup 隔离未验收
RUNTIME_WORKER_VERIFY_CGROUP_ROOT=/sys/fs/cgroup/system.slice/beecodeai-daemon-v6.service \
  bun run verify:claude-worker-isolation
```

## 环境变量

- `BEECODEAI_ENV`：运行时部署代号（默认 `dev`，数据根在仓库 `data/`）。
- `BEECODEAI_DIR`：显式数据根覆盖，只用于开发与验收；生产由安装器按部署代号派生。

主库路径不再有独立覆盖项，统一由「数据根 + 环境后缀」派生（`src/db/data-paths.ts`）：
dev → `data/beecodeai-dev.db`；部署代号 → `~/.beecodeai-<代号>/beecodeai-<代号>.db`。

生成迁移用 `bun run db:generate`（内部 `bun --bun drizzle-kit`）；`db:migrate`/`db:push`
此前在 Node 与 Bun 下都因缺少 SQLite 驱动失败，已删除——启动迁移由 daemon 自己在
`src/db/database.ts` 应用。

## 安全

- provider env（含 API key）从 daemon DB 只读读取，**不硬编码**
- badkey 场景用假 key（`sk-invalid-...`），不涉及真实凭证
- threadId 是 codex 内部 id，非凭证
