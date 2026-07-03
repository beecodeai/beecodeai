/**
 * Codex runtime 三场景集成验证（normal / badkey / badmodel）
 *
 * 用真实 provider 启动 CodexRuntime，验证运行时错误的 SDKMessage 格式
 * 对齐 Claude SDK（result-error / subtype=error_during_execution）。
 *
 * 依赖：codex CLI、真实 LLM API（消耗少量 token）。
 * 数据源：provider env 从 daemon DB 只读读取（key 不硬编码）。
 * 无敏感信息：badkey 场景用假 key 'sk-invalid-...'，不涉及真实凭据。
 *
 * 用法：
 *   npx tsx scripts/verify-codex.ts [normal|badkey|badmodel]   # 默认 normal
 *
 * 环境变量：
 *   BEECODEAI_DB_PATH          — 覆盖 DB 路径（默认跟随 BEECODEAI_ENV，未设则 dev→data/）
 *   BEECODEAI_VERIFY_PROVIDER  — 覆盖 provider id（默认 mimopro-openai）
 *
 * 预期（对齐 Claude SDK）：
 *   normal   → result-success
 *   badkey   → result-error（含 401 + url）
 *   badmodel → result-error
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { CodexRuntime } from '../src/runtime/codex/CodexRuntime'

const { getBeecodeaiDir, getEnvSuffix } = await import('../src/env-config.js')
const DB_PATH = process.env.BEECODEAI_DB_PATH ?? join(getBeecodeaiDir(), `beecodeai${getEnvSuffix()}.db`)
const PROVIDER = process.env.BEECODEAI_VERIFY_PROVIDER ?? 'mimopro-openai'

function loadProviderEnv(id: string): Record<string, string> {
  const db = new Database(DB_PATH, { readonly: true })
  try {
    const row = db.prepare('SELECT env FROM model_providers WHERE id = ?').get(id) as { env: string }
    return JSON.parse(row.env) as Record<string, string>
  } finally {
    db.close()
  }
}

async function* makeInput(text: string): AsyncIterable<SDKUserMessage> {
  yield {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
  } as SDKUserMessage
}

const scenario = process.argv[2] ?? 'normal'
const env = loadProviderEnv(PROVIDER)
env.OPENAI_BASE_URL = (env.OPENAI_BASE_URL ?? '').trim() // DB 真实配置，trim 尾空格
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
    const m = msg as { type: string; subtype?: string; is_error?: boolean; result?: string; status?: string }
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
await session.close().catch(() => {})
process.exit(0)
