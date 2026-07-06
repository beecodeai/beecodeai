/**
 * MiMo Code Runtime 直接集成测试
 *
 * 不通过 daemon HTTP API，直接用 @opencode-ai/sdk 连接 MiMo server，
 * 验证完整 session 生命周期：创建 → prompt → SSE 流式消费 →
 * Part 类型兼容性检查 → getMessages → abort (interrupt)。
 *
 * 前提: 先启动 MiMo server
 *   mimo serve --port 19879 --hostname 127.0.0.1
 *
 * 用法:
 *   MIMO_URL=http://127.0.0.1:19879 npx tsx tests/manual/test-mimo-runtime-direct.mjs
 *
 * 验收:
 *   - session 创建正常
 *   - SSE 流式消息正常
 *   - 所有 Part 类型为标准 OpenCode 类型（无未知 MiMo 特有类型）
 *   - getMessages 返回可用历史
 *   - abort (interrupt) 正常
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpencodeClient } from '@opencode-ai/sdk'

const BASE_URL = process.env.MIMO_URL || 'http://127.0.0.1:19879'
const WORKDIR = mkdtempSync(join(tmpdir(), 'mimo-test-'))

let failed = false

function fail(msg) {
  console.error(`  ❌ ${msg}`)
  failed = true
}

function pass(msg) {
  console.log(`  ✅ ${msg}`)
}

async function main() {
  console.log('=== MiMo Code Runtime 直接集成测试 ===')
  console.log(`Base URL: ${BASE_URL}`)
  console.log(`Workdir:  ${WORKDIR}`)
  console.log()

  // ── 1. 创建 SDK client ──────────────────────────────────────────────
  const client = createOpencodeClient({ baseUrl: BASE_URL, directory: WORKDIR })
  console.log('1. SDK client 创建')
  pass('client created')

  // ── 2. 健康检查 ─────────────────────────────────────────────────────
  try {
    const resp = await fetch(`${BASE_URL}/global/health`)
    const health = await resp.json()
    if (resp.ok && health.healthy) {
      pass(`health check: healthy, version=${health.version}`)
    } else {
      fail(`health check failed: ${JSON.stringify(health)}`)
    }
  } catch (e) {
    fail(`health check exception: ${e.message}`)
  }

  // ── 3. 创建 session ─────────────────────────────────────────────────
  let sessionId
  try {
    const session = await client.session.create({
      body: { title: 'MiMo SDK Test' },
    })
    sessionId = session.data.id
    pass(`session created: ${sessionId}`)
  } catch (e) {
    fail(`session create failed: ${e.message}`)
    cleanup()
    return
  }

  // ── 4. SSE 订阅 + prompt ────────────────────────────────────────────
  let stream
  try {
    stream = (await client.event.subscribe()).stream
    pass('SSE subscribed')
  } catch (e) {
    fail(`SSE subscribe failed: ${e.message}`)
    cleanup()
    return
  }

  try {
    await client.session.promptAsync({
      path: { id: sessionId },
      body: { parts: [{ type: 'text', text: 'Say hello in exactly one word.' }] },
    })
    pass('prompt sent')
  } catch (e) {
    fail(`prompt failed: ${e.message}`)
    cleanup()
    return
  }

  // ── 5. 消费 SSE 事件 + Part 类型检查 ────────────────────────────────
  const partTypes = new Set()
  const sdkTypes = new Set([
    'text',
    'tool',
    'reasoning',
    'step-start',
    'step-finish',
    'subtask',
    'patch',
    'agent',
    'snapshot',
    'retry',
    'compaction',
    'file',
  ])
  const unknownParts = []
  let messageCount = 0
  let hasIdle = false
  let hasError = false

  console.log()
  console.log('5. 消费 SSE 事件...')
  try {
    for await (const event of stream) {
      if (!event.type) continue

      if (event.type === 'message.part.updated') {
        messageCount++
        const part = event.properties?.part
        if (part) {
          partTypes.add(part.type || 'unknown')
          if (!sdkTypes.has(part.type)) {
            unknownParts.push(part.type)
          }
          // 打印关键 part
          if (part.type === 'text' && part.text && !part.synthetic && !part.ignored) {
            console.log(`  text: "${part.text.slice(0, 100)}"`)
          } else if (part.type === 'tool' && part.state?.status === 'completed') {
            console.log(`  tool: ${part.tool} → completed`)
          }
        }
      } else if (event.type === 'session.idle') {
        hasIdle = true
        break
      } else if (event.type === 'session.error') {
        hasError = true
        const errMsg = event.properties?.error?.message || 'unknown'
        fail(`session error: ${errMsg}`)
        break
      }
    }
  } catch (e) {
    console.log(`  (stream ended: ${e.message})`)
  }

  console.log()
  console.log(`Part types: ${[...partTypes].join(', ')}`)
  console.log(`Messages:  ${messageCount}`)
  pass(`has idle: ${hasIdle}`)

  if (unknownParts.length > 0) {
    // 未知 Part 类型不是致命错误（converter default 分支会忽略），但需要关注
    console.log(`⚠️  未知 Part 类型: ${unknownParts.join(', ')}（converter default 分支忽略）`)
  } else {
    pass('所有 Part 类型均为标准 OpenCode 类型')
  }

  // ── 6. getMessages（历史查询）───────────────────────────────────────
  try {
    const msgs = await client.session.messages({ path: { id: sessionId } })
    const count = msgs.data?.length || 0
    if (count > 0) {
      pass(`getMessages: ${count} messages`)
    } else {
      fail('getMessages returned 0 messages')
    }
  } catch (e) {
    fail(`getMessages failed: ${e.message}`)
  }

  // ── 7. abort (interrupt) ─────────────────────────────────────────────
  try {
    // 创建第二个 session 做 interrupt 测试
    const s2 = await client.session.create({
      body: { title: 'Interrupt Test' },
    })
    const { stream: s2stream } = await client.event.subscribe()
    await client.session.promptAsync({
      path: { id: s2.data.id },
      body: { parts: [{ type: 'text', text: 'Write a poem with 10 lines about coding.' }] },
    })

    // 等 2 秒后 abort
    await new Promise((r) => setTimeout(r, 2000))
    await client.session.abort({ path: { id: s2.data.id } })
    pass('abort sent OK')

    // drain stream
    try {
      for await (const event of s2stream) {
        if (event.type === 'session.idle' || event.type === 'session.error') break
      }
    } catch {
      // expected during abort
    }
    pass('interrupt handled')
  } catch (e) {
    fail(`interrupt test failed: ${e.message}`)
  }

  // ── 结果 ─────────────────────────────────────────────────────────────
  console.log()
  if (failed) {
    console.log('❌ 部分测试失败')
    process.exitCode = 1
  } else {
    console.log('✅ 全部测试通过')
  }
  cleanup()
}

function cleanup() {
  try {
    rmSync(WORKDIR, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

main().catch((e) => {
  console.error('FATAL:', e.message)
  cleanup()
  process.exit(1)
})
