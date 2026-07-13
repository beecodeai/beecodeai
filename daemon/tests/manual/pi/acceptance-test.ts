/**
 * PiRuntime 验收测试
 *
 * 用法: source data-sources/llm-apikey.env && npx tsx tests/manual/pi/acceptance-test.ts
 */
import { PiRuntime } from '../../../src/runtime/pi/PiRuntime.js'

async function main(): Promise<void> {
  // 使用标准 daemon provider 格式（OPENAI_API_KEY，与其他 runtime 统一）
  const apiKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY
  if (!apiKey) {
    console.error('Set DEEPSEEK_API_KEY or OPENAI_API_KEY')
    process.exit(1)
  }

  const runtime = new PiRuntime()
  console.log('=== 1. Basic info ===')
  console.log('ID:', runtime.id)
  console.log('Name:', runtime.name)
  console.log('Capabilities:', JSON.stringify(runtime.capabilities))

  // ─── Test 1: createSession + prompt + streaming ──────────────────
  console.log('\n=== 2. createSession + prompt + streaming ===')
  const session = await runtime.createSession({
    sessionId: 'acceptance-test-001',
    workdir: '/tmp/pi-acceptance-test',
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: {
      OPENAI_API_KEY: apiKey,
      OPENAI_MODEL: 'deepseek-v4-pro[1m]',
    },
    isResume: false,
  })
  console.log('Session ID:', session.sessionId, 'PID:', session.pid)

  let msgCount = 0
  const types = new Set<string>()
  const msgPromise = (async () => {
    for await (const output of session.messages()) {
      for (const m of output.normalized) {
        types.add(m.type)
        msgCount++
        if (m.type === 'assistant') {
          const content = m.message?.content
          if (Array.isArray(content)) {
            for (const c of content) {
              if (c.type === 'text') console.log('  TEXT:', c.text.slice(0, 120))
              if (c.type === 'tool_use')
                console.log('  TOOL:', c.name, JSON.stringify(c.input).slice(0, 100))
            }
          }
        } else if (m.type === 'result') {
          console.log('  RESULT:', m.subtype, (m as { result?: string }).result?.slice(0, 100))
        }
      }
      if (types.has('result')) break
    }
  })()

  await session.prompt({ text: 'Run: echo "PiRuntime acceptance test PASSED"' })
  const timeout = setTimeout(() => {
    console.log('TIMEOUT')
    session.close()
  }, 30000)
  await msgPromise
  clearTimeout(timeout)

  console.log('Message types:', [...types].join(', '))
  console.log('Total messages:', msgCount)
  const hasText = types.has('assistant')
  const hasResult = types.has('result')
  console.log('Streaming test:', hasText && hasResult ? '✅ PASSED' : '❌ FAILED')

  // ─── Test 2: interrupt ──────────────────────────────────────────
  console.log('\n=== 3. interrupt test ===')
  const session2 = await runtime.createSession({
    sessionId: 'acceptance-test-002',
    workdir: '/tmp/pi-acceptance-test',
    agentId: 'test-agent',
    taskId: 'test-task',
    providerEnv: {
      OPENAI_API_KEY: apiKey,
      OPENAI_MODEL: 'deepseek-v4-pro[1m]',
    },
    isResume: false,
  })

  await session2.prompt({
    text: 'Write a bash script that counts from 1 to 50 with 0.3s sleep. Make it verbose with echo for each number.',
  })
  setTimeout(() => session2.interrupt(), 4000)

  let interrupted = false
  for await (const output of session2.messages()) {
    for (const m of output.normalized) {
      if (m.type === 'result') {
        interrupted = true
        console.log('  Got result after interrupt:', (m as { subtype?: string }).subtype)
      }
    }
    if (interrupted) break
  }
  console.log('Interrupt test:', interrupted ? '✅ PASSED' : '❌ FAILED')

  // ─── Test 3: close ──────────────────────────────────────────────
  console.log('\n=== 4. close test ===')
  await session.close()
  await session2.close()
  console.log('Close test: ✅ PASSED (no errors)')

  // ─── Summary ─────────────────────────────────────────────────────
  console.log('\n=== ACCEPTANCE SUMMARY ===')
  const allPassed = hasText && hasResult && interrupted
  console.log('createSession:', '✅')
  console.log('prompt + streaming:', hasText && hasResult ? '✅' : '❌')
  console.log('interrupt:', interrupted ? '✅' : '❌')
  console.log('close:', '✅')
  console.log(allPassed ? '\n🎉 ALL TESTS PASSED' : '\n❌ SOME TESTS FAILED')
  process.exit(allPassed ? 0 : 1)
}

main().catch((err) => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
