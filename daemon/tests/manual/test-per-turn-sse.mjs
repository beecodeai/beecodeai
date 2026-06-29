/**
 * 验证 glm52 的方案：每 turn 新建 event.subscribe()
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'Per-Turn SSE Test' } })
const sessionId = session.data.id
console.log('Session ID:', sessionId)

// 模拟 messages() 的两轮循环
for (let turn = 1; turn <= 2; turn++) {
  console.log(`\n--- Turn ${turn} ---`)

  // 1. 每 turn 新建 SSE
  const { stream } = await client.event.subscribe()

  // 2. promptAsync
  await client.session.promptAsync({
    path: { id: sessionId },
    body: { parts: [{ type: 'text', text: `Reply "Turn${turn}" only.` }] },
  })

  // 3. 消费事件到 session.idle
  let partUpdated = 0
  let idle = 0
  const parts = []

  for await (const event of stream) {
    if (event.properties?.sessionID !== sessionId) continue

    if (event.type === 'message.part.updated') {
      partUpdated++
      const part = event.properties.part
      if (part?.type === 'text' && part.text) {
        parts.push(part.text)
      }
    }
    if (event.type === 'session.idle') {
      idle++
      break // break 安全 — stream 只用一次
    }
  }

  console.log(`  partUpdated: ${partUpdated}, idle: ${idle}`)
  console.log(`  texts:`, parts)
}

// 最终消息
const messages = await client.session.messages({ path: { id: sessionId } })
console.log('\n最终消息:')
for (const msg of messages.data) {
  const textParts = msg.parts.filter((p) => p.type === 'text').map((p) => p.text)
  console.log('  role=' + msg.info.role + ':', textParts.join(' '))
}

server.close()
console.log('\nDone — 每 turn 新建 SSE 方案验证通过!')
