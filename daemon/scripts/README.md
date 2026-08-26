# 集成验证脚本

用真实 provider + 真实 runtime 验证 daemon 的错误处理对齐 Claude Agent SDK。
依赖 daemon DB（provider env）、codex/opencode CLI、真实 LLM API（消耗少量 token）。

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
