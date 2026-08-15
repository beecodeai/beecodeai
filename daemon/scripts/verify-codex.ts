/**
 * Codex runtime 三场景集成验证（normal / badkey / badmodel）
 *
 * 用真实 provider 启动 CodexRuntime，验证运行时错误的 SDKMessage 格式
 * 对齐 Claude SDK（result-error / subtype=error_during_execution）。
 *
 * 依赖：codex CLI、真实 LLM API（消耗少量 token）。
 * 凭证：ACCEPTANCE_OPENAI_RESPONSE_* 环境变量（.env.acceptance）。
 * 无敏感信息：badkey 场景用假 key 'sk-invalid-...'，不涉及真实凭证。
 *
 * 用法：
 *   npx tsx scripts/verify-codex.ts [normal|badkey|badmodel]   # 默认 normal
 *
 * 环境变量：
 *   ACCEPTANCE_OPENAI_RESPONSE_API_KEY   — 必填
 *   ACCEPTANCE_OPENAI_RESPONSE_BASE_URL  — 可选，默认 token-plan-cn.xiaomimimo.com/v1
 *   ACCEPTANCE_OPENAI_RESPONSE_MODEL     — 可选，默认 mimo-v2.5-pro[1m]
 *
 * 预期（对齐 Claude SDK）：
 *   normal   → result-success
 *   badkey   → result-error（含 401 + url）
 *   badmodel → result-error
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { CodexRuntime } from '../src/runtime/codex/CodexRuntime'
import { loadAcceptanceEnv } from './shared/env'

async function* makeInput(text: string): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as SDKUserMessage
}

const scenario = process.argv[2] ?? 'normal'
const { response } = loadAcceptanceEnv()
const env: Record<string, string> = { ...response.env }
if (scenario === 'badkey') env.OPENAI_API_KEY = 'sk-invalid-codex-key-xxx'
if (scenario === 'badmodel') env.OPENAI_MODEL = 'nonexistent-mimo-model-xyz[1m]'

console.log(
  `\n########## codex scenario=${scenario} baseURL=${env.OPENAI_BASE_URL} model=${env.OPENAI_MODEL} ##########`,
)

const workdir = mkdtempSync(join(tmpdir(), 'verify-codex-'))
const runtime = new CodexRuntime()
const session = await runtime.createSession({
  sessionId: `verify-codex-${scenario}`,
  workdir,
  agentId: 'verify',
  taskId: 'verify',
  providerEnv: env,
  input: makeInput('回复：收到'),
})

let n = 0
let sawErr = false
let sawOk = false
try {
  for await (const msg of session.messages()) {
    n++
    const m = msg as {
      type: string
      subtype?: string
      is_error?: boolean
      result?: string
      status?: string
    }
    if (m.type === 'result') {
      if (m.is_error === true || m.subtype !== 'success') sawErr = true
      else sawOk = true
      console.log(
        `  [msg#${n}] RESULT subtype=${m.subtype} is_error=${m.is_error} :: ${(m.result ?? '').slice(0, 160)}`,
      )
    } else if (m.type === 'system') {
      console.log(`  [msg#${n}] SYSTEM subtype=${m.subtype} status=${m.status ?? ''}`)
    } else {
      console.log(`  [msg#${n}] ${m.type} ${m.subtype ?? ''}`)
    }
  }
} catch (e) {
  console.log(`  [messages() 抛错] ${e instanceof Error ? e.message : String(e)}`)
}
console.log(`  → 共 ${n} 条 | success=${sawOk} result-error=${sawErr}`)
if (scenario === 'normal') console.log(sawOk ? '  ✅ codex normal 成功' : '  ⚠️ codex normal 未成功')
else console.log(sawErr ? '  ✅ 错误产出 result-error（对齐 SDK）' : '  ⚠️ 错误未产出 result-error')
await session.close().catch(() => {
  // Best-effort cleanup for this standalone diagnostic script.
})
process.exit(0)
