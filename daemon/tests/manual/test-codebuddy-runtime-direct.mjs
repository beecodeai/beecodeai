/**
 * CodeBuddyRuntime 本地集成测试
 *
 * 直接 import CodeBuddyRuntime 测试完整 session 生命周期，
 * 绕过 HTTP API 层验证核心 runtime 功能。
 *
 * 用法: npx tsx tests/manual/test-codebuddy-runtime-direct.mjs
 */

import { CodeBuddyRuntime } from '../../src/runtime/codebuddy/CodeBuddyRuntime.js'

const API_KEY = process.env.CODEBUDDY_API_KEY
const BASE_URL = process.env.CODEBUDDY_BASE_URL

if (!API_KEY) {
  console.error('❌ CODEBUDDY_API_KEY 未设置')
  process.exit(1)
}
if (!BASE_URL) {
  console.error('❌ CODEBUDDY_BASE_URL 未设置')
  process.exit(1)
}

async function main() {
  console.log('=== CodeBuddyRuntime 直接集成测试 ===')

  const rt = new CodeBuddyRuntime()
  console.log('runtime:', rt.id, rt.name)

  const sessionId = `direct-test-${Date.now()}`

  const opts = {
    sessionId,
    workdir: process.cwd(),
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: {
      CODEBUDDY_API_KEY: API_KEY,
      CODEBUDDY_BASE_URL: BASE_URL,
      CODEBUDDY_MODEL: 'deepseek-v4-pro',
    },
    agentContext: {
      agent: { id: 'test', display_name: 'Test', description: 'Test agent' },
      repo: {
        id: 'test',
        repo_type: 'github',
        git_url: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        local_path: null,
      },
    },
    input: (async function* () {
      yield {
        type: 'user',
        message: { role: 'user', content: 'echo integration_ok' },
        parent_tool_use_id: null,
      }
    })(),
    isResume: false,
  }

  const session = await rt.createSession(opts)
  console.log(`session: daemon=${session.sessionId} cb=${session.codebuddySessionId}`)

  // 消费消息
  let msgCount = 0
  let hasResult = false
  let hasInit = false
  for await (const msg of session.messages()) {
    msgCount++
    const t = msg.type + (msg.subtype ? `/${msg.subtype}` : '')
    if (t === 'system/init') hasInit = true
    if (t === 'assistant') {
      for (const b of msg.message?.content || []) {
        if (b.type === 'text') console.log(`  text: ${b.text?.slice(0, 100)}`)
        if (b.type === 'tool_use') console.log(`  tool: ${b.name}`)
      }
    }
    if (t.startsWith('result/')) {
      console.log(`  result: ${t}`)
      hasResult = true
    }
  }
  console.log(`messages: ${msgCount}, init: ${hasInit}, result: ${hasResult}`)

  // canResume（无 DB 持久化，应返回 false）
  const canR = await rt.canResume(sessionId, process.cwd())
  console.log(`canResume (no DB): ${canR}`)

  // close
  await session.close()
  console.log('closed')

  console.log(hasResult && hasInit ? '\n✅ CodeBuddyRuntime 集成测试通过' : '\n❌ 失败')
  process.exit(hasResult && hasInit ? 0 : 1)
}

main().catch((err) => {
  console.error('FATAL:', err)
  process.exit(1)
})
