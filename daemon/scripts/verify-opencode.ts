/**
 * OpenCode runtime 三场景集成验证（normal / badkey / badmodel）
 *
 * 用真实 provider 启动 OpenCodeRuntime，验证 session.error 产出 result-error
 * （对齐 Claude SDK），而非修复前的 system/status。
 *
 * 依赖：opencode CLI、真实 LLM API（消耗少量 token）。
 * 数据源：provider env 从 daemon DB 只读读取（key 不硬编码）。
 * 无敏感信息：badkey 场景用假 key 'sk-invalid-...'，不涉及真实凭据。
 *
 * 用法：
 *   npx tsx scripts/verify-opencode.ts [normal|badkey|badmodel]   # 默认 normal
 *
 * 环境变量：
 *   BEECODEAI_DB_PATH          — 覆盖 DB 路径（默认跟随 BEECODEAI_ENV，未设则 dev→data/）
 *   BEECODEAI_VERIFY_PROVIDER  — 覆盖 provider id（默认 mimopro-openai）
 *
 * 预期（对齐 Claude SDK）：
 *   normal   → result-success
 *   badkey   → result-error（修复前是 system/status "Session error"）
 *   badmodel → result-error
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import {
  buildOpencodeProviders,
  getOpencodeServerUrl,
  initOpencodeServer,
} from '../src/services/opencode-server'
import { OpenCodeRuntime } from '../src/runtime/opencode/OpenCodeRuntime'

const { getBeecodeaiDir, getEnvSuffix } = await import('../src/env-config.js')
const DB_PATH = process.env.BEECODEAI_DB_PATH ?? join(getBeecodeaiDir(), `beecodeai${getEnvSuffix()}.db`)
const PROVIDER = process.env.BEECODEAI_VERIFY_PROVIDER ?? 'mimopro-openai'

function loadProviderRow(id: string): { id: string; env: Record<string, string> } {
  const db = new Database(DB_PATH, { readonly: true })
  try {
    const row = db.prepare('SELECT id, env FROM model_providers WHERE id = ?').get(id) as {
      id: string
      env: string
    }
    return { id: row.id, env: JSON.parse(row.env) as Record<string, string> }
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
const row = loadProviderRow(PROVIDER)
const env: Record<string, string> = { ...row.env }
env.OPENAI_BASE_URL = (env.OPENAI_BASE_URL ?? '').trim() // trim 尾空格
if (scenario === 'badkey') env.OPENAI_API_KEY = 'sk-invalid-opencode-key-xxx'
if (scenario === 'badmodel') env.OPENAI_MODEL = 'nonexistent-mimo-model-xyz[1m]'
env.OPENCODE_PROVIDER_ID = PROVIDER

console.log(
  `\n########## opencode scenario=${scenario} baseURL=${env.OPENAI_BASE_URL} model=${env.OPENAI_MODEL} ##########`,
)

const configs = buildOpencodeProviders(
  [{ id: row.id, env, display_name: row.id, created_at: 0, updated_at: 0 }] as never,
  new Set([PROVIDER]),
)
initOpencodeServer(configs)
const serverUrl = await getOpencodeServerUrl()

const workdir = mkdtempSync(join(tmpdir(), 'verify-oc-'))
const runtime = new OpenCodeRuntime({ serverUrl })
const session = await runtime.createSession({
  sessionId: `verify-oc-${scenario}`,
  workdir,
  agentId: 'verify',
  taskId: 'verify',
  providerEnv: env,
  input: makeInput('回复：收到'),
})

let n = 0
let sawErr = false
let sawOk = false
let sawSystemStatus = false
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
      if (m.subtype === 'status') sawSystemStatus = true
      console.log(`  [msg#${n}] SYSTEM subtype=${m.subtype} status=${m.status ?? ''}`)
    } else {
      console.log(`  [msg#${n}] ${m.type} ${m.subtype ?? ''}`)
    }
  }
} catch (e) {
  console.log(`  [messages() 抛错] ${e instanceof Error ? e.message : String(e)}`)
}
console.log(
  `  → 共 ${n} 条 | success=${sawOk} result-error=${sawErr} system/status=${sawSystemStatus}`,
)
if (scenario === 'normal') {
  console.log(sawOk ? '  ✅ opencode normal 成功' : '  ⚠️ opencode normal 未成功')
} else {
  console.log(
    sawErr ? '  ✅ 错误产出 result-error（对齐 SDK）' : '  ⚠️ 错误产出 system/status（BUG）',
  )
}
await session.close().catch(() => {})
process.exit(0)
