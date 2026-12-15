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

夜间 job 跑 `deploy/ci/run-runtime-verifiers.mjs`：7 个 Runtime 的 `*-worker-sigkill`
（pi/claude/codex/codebuddy/opencode/qwencode/goose）、`pi-worker-bootstrap`、
`worker-gate-concurrency`（24 并发 × 3 进程 cgroup 断言）、goose loopback 的 shell-read/write、
DSH 三种模型协议（`pi-worker-bootstrap` 已在 `--nightly` 阶段跑，矩阵不再重复）。每条验证器跑在独立的 delegated systemd unit 里，cgroup root
指向 unit 自身（普通进程里指自建 root 会 EACCES）；本地复跑先
`set -a; . ~/.beecodeai-ci/acceptance.env; set +a`，再执行该脚本（`--only <id>` 单跑，`--list` 列出 id，`--doctor` 打印各 Runtime 版本）。每条验证器启动前会
校验对应 Runtime 二进制存在并打印版本，缺失直接判失败。

已知失败、暂不进矩阵的四条（原因写在脚本 `KNOWN_FAILING` / 下方，修好后删掉即回到矩阵）：

- `verify:mimocode-worker-sigkill`：running 阶段 SIGKILL 后 10s 内 session cgroup 仍有进程，待定位产品泄漏还是等待过短。
- `verify:pi-worker-resume`：resume 后第二次提问 404，待确认 resume 是否丢 provider 配置。
- `verify:claude-worker-isolation`：等「session A 里出现 sleep 60」30s 超时，待确认是 Claude CLI 工具调用行为变化还是验证器假设过期。
- `verify:goose-terminal-sigkill`：命令「逃出 Worker 进程组」（pgid 断言 124172 !== 123912），待确认是产品隔离缺陷还是验证器的进程组假设。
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

- `BEECODEAI_DB_PATH`：覆盖 DB 路径（默认跟随 `BEECODEAI_ENV`，未设则 dev→`data/`）

## 安全

- provider env（含 API key）从 daemon DB 只读读取，**不硬编码**
- badkey 场景用假 key（`sk-invalid-...`），不涉及真实凭证
- threadId 是 codex 内部 id，非凭证
