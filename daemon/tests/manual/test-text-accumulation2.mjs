/**
 * 验证 TextPart 累积行为 — 长文本 + delta 字段
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'Text Accum Test 2' } })
const sessionId = session.data.id

const { stream } = await client.event.subscribe()

await client.session.promptAsync({
  path: { id: sessionId },
  body: {
    parts: [
      {
        type: 'text',
        text: 'Write a detailed 10-sentence story about a cat named Milo. Include vivid descriptions.',
      },
    ],
  },
})

// 收集所有事件
const allEvents = []
for await (const event of stream) {
  if (event.properties?.sessionID !== sessionId) continue
  allEvents.push(event)
  if (event.type === 'session.idle') break
}

// 分析 text part 更新
const textPartUpdates = allEvents
  .filter((e) => e.type === 'message.part.updated' && e.properties?.part?.type === 'text')
  .map((e) => ({
    id: e.properties.part.id,
    len: e.properties.part.text?.length || 0,
    text: e.properties.part.text,
    hasTimeEnd: !!e.properties.part.time?.end,
    delta: e.properties.delta,
  }))

console.log('TextPart.updated 事件数:', textPartUpdates.length)
for (let i = 0; i < textPartUpdates.length; i++) {
  const u = textPartUpdates[i]
  console.log(
    `  [${i}] id=${u.id} len=${u.len} hasTimeEnd=${u.hasTimeEnd} delta=${u.delta ? JSON.stringify(u.delta.substring(0, 40)) : 'null'}`,
  )
}

// 检查独立的 delta 事件
const deltaEvents = allEvents.filter((e) => e.type === 'message.part.delta')
console.log('\nmessage.part.delta 事件数:', deltaEvents.length)
if (deltaEvents.length > 0) {
  console.log('前 5 个 delta:')
  for (const e of deltaEvents.slice(0, 5)) {
    console.log(
      `  partID=${e.properties?.partID} delta=${JSON.stringify(e.properties?.delta?.substring(0, 40))}`,
    )
  }
}

// 统计所有事件类型
const eventTypes = new Map()
for (const e of allEvents) {
  eventTypes.set(e.type, (eventTypes.get(e.type) || 0) + 1)
}
console.log('\n所有事件类型:')
for (const [type, count] of eventTypes) {
  console.log(`  ${type}: ${count}`)
}

server.close()
