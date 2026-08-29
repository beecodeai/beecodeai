# 集成验证脚本

用真实 provider + 真实 runtime 验证 daemon 的错误处理对齐 Claude Agent SDK。
依赖 daemon DB（provider env）、codex/opencode CLI、真实 LLM API（消耗少量 token）。

## 第三方 SDK 兼容补丁

`package.json` 的 `postinstall` 会运行两个临时、精确版本锁定的兼容补丁。它们会修改安装后的 SDK 发布文件，因此依赖升级时必须重新核对上游行为；脚本会在版本或源码锚点不符时直接失败，不能静默跳过。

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

## 脚本

| 脚本 | 用途 |
|---|---|
| `verify-codex.ts` | Codex runtime 三场景（normal/badkey/badmodel）错误格式验证 |
| `verify-opencode.ts` | OpenCode 标准 V1 受管 Worker/cgroup/SQLite/projector 真实验证（普通非 Git 目录） |
| `verify-runtime-worker.ts` | 尚未迁移产品化 L2 的受管 Runtime Worker/cgroup/SQLite/close 旧验证主体；Codex 正常路径不再从此入口执行 |
| `verify-runtime-worker-sigkill.ts` | 九类受管 Runtime Worker 的 start/running/closing SIGKILL 清理验证 |
| `verify-runtime-worker-bootstrap.ts` | 通用 Worker bootstrap 与 cgroup attach 边界验证 |
| `verify-codex-worker-resume.ts` | Codex local/Worker 双向 resume 与 Worker restart 兼容验证 |
| `verify-codex-history.ts` | Codex history 能否读到失败 turn 错误（已知限制验证）|
| `verify-claude-result.ts` | Claude SDK result 格式实测（normal/interrupt/badkey/badmodel），验证中断 vs API 错误的 subtype/terminal_reason/errors |

## 用法

```bash
# codex 三场景
npx tsx scripts/verify-codex.ts normal
npx tsx scripts/verify-codex.ts badkey
npx tsx scripts/verify-codex.ts badmodel

# OpenCode managed Worker（需 RUNTIME_WORKER_VERIFY_CGROUP_ROOT 与真实 provider；使用 Bun 执行）
pnpm verify:opencode-worker-runtime

# 同一 remote 的两个独立 checkout：用相同的测试 remote 并行执行两次 verifier
RUNTIME_WORKER_VERIFY_OPENCODE_GIT_REMOTE=https://example.invalid/beecodeai-verifier.git \
  pnpm verify:opencode-worker-runtime &
RUNTIME_WORKER_VERIFY_OPENCODE_GIT_REMOTE=https://example.invalid/beecodeai-verifier.git \
  pnpm verify:opencode-worker-runtime &
wait
pnpm verify:opencode-worker-sigkill

# Codex 正常 Worker 生命周期使用产品化 L2；resume/SIGKILL 保留专项入口
beecodeai daemon verify-runtime --runtime codex --provider-config /secure/provider.json
pnpm verify:codex-worker-resume
pnpm verify:codex-worker-sigkill

# codex history（用 verify-codex badkey 运行日志里的 threadId）
npx tsx scripts/verify-codex-history.ts <threadId>

# claude result 格式（4 场景，直接调 claude-agent-sdk）
npx tsx scripts/verify-claude-result.ts normal
npx tsx scripts/verify-claude-result.ts interrupt
npx tsx scripts/verify-claude-result.ts badkey
npx tsx scripts/verify-claude-result.ts badmodel
```

## 环境变量

- `BEECODEAI_DB_PATH`：覆盖 DB 路径（默认跟随 `BEECODEAI_ENV`，未设则 dev→`data/`）
- `BEECODEAI_VERIFY_PROVIDER`：覆盖 provider id（默认 `mimopro-openai`）
- `VERIFY_CLAUDE_MODEL`：`verify-claude-result.ts` 合法基线模型（默认 `deepseek-v4-pro`，按 `ANTHROPIC_BASE_URL` 代理支持的模型调整）

## 安全

- provider env（含 API key）从 daemon DB 只读读取，**不硬编码**
- badkey 场景用假 key（`sk-invalid-...`），不涉及真实凭证
- threadId 是 codex 内部 id，非凭证
