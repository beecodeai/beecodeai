# 集成验证脚本

用真实 provider + 真实 runtime 验证 daemon 的错误处理对齐 Claude Agent SDK。
依赖 daemon DB（provider env）、codex/opencode CLI、真实 LLM API（消耗少量 token）。

## 脚本

| 脚本 | 用途 |
|---|---|
| `verify-codex.ts` | Codex runtime 三场景（normal/badkey/badmodel）错误格式验证 |
| `verify-opencode.ts` | OpenCode runtime 三场景验证（session.error → result-error）|
| `verify-codex-history.ts` | Codex history 能否读到失败 turn 错误（已知限制验证）|

## 用法

```bash
# codex 三场景
npx tsx scripts/verify-codex.ts normal
npx tsx scripts/verify-codex.ts badkey
npx tsx scripts/verify-codex.ts badmodel

# opencode 三场景
npx tsx scripts/verify-opencode.ts normal
npx tsx scripts/verify-opencode.ts badkey
npx tsx scripts/verify-opencode.ts badmodel

# codex history（用 verify-codex badkey 运行日志里的 threadId）
npx tsx scripts/verify-codex-history.ts <threadId>
```

## 环境变量

- `BEECODEAI_DB_PATH`：覆盖 DB 路径（默认 `~/.beecodeai-v4/beecodeai-v4.db`）
- `BEECODEAI_VERIFY_PROVIDER`：覆盖 provider id（默认 `mimopro-openai`）

## 安全

- provider env（含 API key）从 daemon DB 只读读取，**不硬编码**
- badkey 场景用假 key（`sk-invalid-...`），不涉及真实凭据
- threadId 是 codex 内部 id，非凭据
