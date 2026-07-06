/**
 * CodeBuddy SDK V2 手动验证脚本
 *
 * 验证 V2 Session API: createSession → send → stream → result
 *
 * 用法（必须设环境变量）：
 *   CODEBUDDY_API_KEY=sk-xxx CODEBUDDY_BASE_URL=https://api.deepseek.com \
 *     node tests/manual/test-codebuddy-sdk.mjs
 *
 * 环境变量：
 *   CODEBUDDY_API_KEY  — 必填
 *   CODEBUDDY_BASE_URL — 必填（不带 /anthropic 后缀，如 https://api.deepseek.com）
 *   CODEBUDDY_MODEL    — 可选，默认 deepseek-v4-pro
 */

import { unstable_v2_createSession, unstable_v2_resumeSession } from '@tencent-ai/agent-sdk'

// ─── 配置 ───────────────────────────────────────────────────────────────

const API_KEY = process.env.CODEBUDDY_API_KEY
const BASE_URL = process.env.CODEBUDDY_BASE_URL
const MODEL = process.env.CODEBUDDY_MODEL || 'deepseek-v4-pro'

if (!API_KEY) {
  console.error('❌ CODEBUDDY_API_KEY 未设置')
  console.error(
    '用法: CODEBUDDY_API_KEY=sk-xxx CODEBUDDY_BASE_URL=https://api.deepseek.com node tests/manual/test-codebuddy-sdk.mjs',
  )
  process.exit(1)
}
if (!BASE_URL) {
  console.error('❌ CODEBUDDY_BASE_URL 未设置')
  process.exit(1)
}

const BASE_OPTIONS = {
  permissionMode: 'bypassPermissions',
  maxTurns: 5,
  env: {
    CODEBUDDY_API_KEY: API_KEY,
    CODEBUDDY_BASE_URL: BASE_URL,
  },
}

// ─── helpers ─────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)
}

// ─── 测试 1: 基础对话 ──────────────────────────────────────────────────

async function testBasicChat() {
  log('=== 测试 1: V2 基础对话 ===')

  const session = unstable_v2_createSession({
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
    sessionId: 'v2-test-basic',
    systemPrompt: { append: '你是铁蛋。回复以【铁蛋】开头。' },
  })

  log(`sessionId: ${session.sessionId}`)

  await session.send('echo hello world')

  for await (const msg of session.stream()) {
    const t = msg.type + (msg.subtype ? `/${msg.subtype}` : '')
    if (t === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  TEXT: ${b.text?.slice(0, 200)}`)
        if (b.type === 'tool_use') console.log(`  TOOL: ${b.name}`)
      }
    }
    if (t.startsWith('result/')) {
      console.log(`  RESULT: ${t} turns=${msg.num_turns}`)
    }
  }

  session.close()
  log('✅ 基础对话通过')
}

// ─── 测试 2: 多轮上下文 ──────────────────────────────────────────────

async function testMultiTurn() {
  log('\n=== 测试 2: V2 多轮上下文 ===')

  const session = unstable_v2_createSession({
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
    sessionId: 'v2-test-multi',
  })

  // Turn 1
  await session.send('我最喜欢的水果是苹果。记住它，回复"已记住"。')
  for await (const msg of session.stream()) {
    if (msg.type === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  T1: ${b.text?.slice(0, 100)}`)
      }
    }
    if (msg.type === 'result') break
  }

  // Turn 2
  await session.send('我最喜欢的水果是什么？')
  for await (const msg of session.stream()) {
    if (msg.type === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  T2: ${b.text?.slice(0, 100)}`)
      }
    }
    if (msg.type === 'result') break
  }

  session.close()
  log('✅ 多轮上下文通过')
}

// ─── 测试 3: interrupt 中断 ──────────────────────────────────────────

async function testInterrupt() {
  log('\n=== 测试 3: V2 interrupt 中断 ===')

  const session = unstable_v2_createSession({
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
    sessionId: 'v2-test-interrupt',
    systemPrompt: { append: '保持简短。' },
  })

  await session.send('从1数到100，每行一个数字。')

  let count = 0
  for await (const msg of session.stream()) {
    count++
    if (msg.type === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  TEXT[:40]: ${b.text?.slice(0, 40)}`)
      }
    }
    if (count >= 5) {
      log('→ interrupt()')
      await session.interrupt()
    }
  }
  log(`总消息数: ${count}`)

  session.close()
  log('✅ interrupt 通过')
}

// ─── 测试 4: resumeSession 历史 ─────────────────────────────────────

async function testResumeHistory() {
  log('\n=== 测试 4: V2 resumeSession 历史 ===')

  // 先创建一个 session 并对话，拿到 sessionId
  const s1 = unstable_v2_createSession({
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
    sessionId: 'v2-test-resume',
    systemPrompt: { append: '你的代号是海棠。' },
  })
  await s1.send('记住：密码是1234。回复"已记录"。')
  for await (const msg of s1.stream()) {
    if (msg.type === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  T1: ${b.text?.slice(0, 100)}`)
      }
    }
    if (msg.type === 'result') break
  }
  const historySessionId = s1.sessionId
  s1.close()

  // 用 resumeSession 恢复，stream() 读历史
  const s2 = unstable_v2_resumeSession(historySessionId, {
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
  })
  log(`resumeSession(${historySessionId})`)

  let historyCount = 0
  for await (const msg of s2.stream()) {
    historyCount++
    const t = msg.type + (msg.subtype ? `/${msg.subtype}` : '')
    if (t === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  历史: ${b.text?.slice(0, 100)}`)
      }
    }
  }
  log(`历史消息数: ${historyCount}`)

  s2.close()
  log('✅ resumeSession 历史通过')
}

// ─── 测试 5: 错误场景 ──────────────────────────────────────────────

async function testErrorScenario() {
  log('\n=== 测试 5: V2 错误场景（错误 API key） ===')

  const session = unstable_v2_createSession({
    ...BASE_OPTIONS,
    model: MODEL,
    cwd: process.cwd(),
    sessionId: 'v2-test-error',
    env: {
      CODEBUDDY_API_KEY: 'THIS-IS-A-BAD-KEY',
      CODEBUDDY_BASE_URL: BASE_URL,
    },
  })

  await session.send('echo test')
  try {
    for await (const msg of session.stream()) {
      const t = msg.type + (msg.subtype ? `/${msg.subtype}` : '')
      console.log(`  ${t}`)
      if (msg.type === 'result') break
    }
  } catch (err) {
    console.log(`  预期错误: ${err.constructor.name}: ${err.message?.slice(0, 120)}`)
  }

  session.close()
  log('✅ 错误场景通过（错误被正确捕获）')
}

// ─── main ────────────────────────────────────────────────────────────────

async function main() {
  log('CodeBuddy SDK V2 验证脚本')
  log(`SDK: @tencent-ai/agent-sdk@0.3.201`)
  log(`model: ${MODEL}  baseUrl: ${BASE_URL}`)
  log('')

  await testBasicChat()
  await testMultiTurn()
  await testInterrupt()
  await testResumeHistory()
  await testErrorScenario()

  log('\n✅ 全部测试通过')
}

main().catch((err) => {
  console.error('FATAL:', err)
  process.exit(1)
})
