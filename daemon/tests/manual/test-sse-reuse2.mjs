/**
 * 验证 SSE 连接能否跨 turn 复用 — 修正版
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'SSE Reuse Test 2' } })
const sessionId = session.data.id
console.log('Session ID:', sessionId)

// 建立一个长期 SSE 连接
const { stream } = await client.event.subscribe()
const allEvents = []

// 后台持续消费事件，不提前 break
const eventLoop = (async () => {
  for await (const event of stream) {
    if (event.properties?.sessionID !== sessionId) continue
    allEvents.push({ type: event.type, turn: 'unknown' })
    // 不 break，让两个 turn 都完成
  }
})()

// Turn 1
console.log('\n--- Turn 1 ---')
await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Turn1" only.' }] },
})

// 等待 turn 1 完成（polling session status）
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 500))
  const status = await client.session.status()
  const s = status.data[sessionId]
  if (s?.type === 'idle') break
}
console.log('Turn 1 完成')

// Turn 2
console.log('\n--- Turn 2 ---')
await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Turn2" only.' }] },
})

// 等待 turn 2 完成
for (let i = 0; i < 60; i++) {
  await new Promise((r) => setTimeout(r, 500))
  const status = await client.session.status()
  const s = status.data[sessionId]
  if (s?.type === 'idle') break
}
console.log('Turn 2 完成')

// 等一下让事件传播
await new Promise((r) => setTimeout(r, 1000))
stream.return() // 关闭 SSE
await eventLoop

console.log('\n总事件数:', allEvents.length)

// 分析事件按 turn 分组
const turn1IdleIdx = allEvents.findIndex((e) => e.type === 'session.idle')
const turn2IdleIdx = allEvents.findLastIndex((e) => e.type === 'session.idle')

console.log('Turn 1 idle 索引:', turn1IdleIdx)
console.log('Turn 2 idle 索引:', turn2IdleIdx)

if (turn1IdleIdx >= 0 && turn2IdleIdx > turn1IdleIdx) {
  const turn1Evts = allEvents.slice(0, turn1IdleIdx + 1)
  const turn2Evts = allEvents.slice(turn1IdleIdx + 1, turn2IdleIdx + 1)
  console.log('Turn 1 事件数:', turn1Evts.length)
  console.log('Turn 2 事件数:', turn2Evts.length)
  console.log('Turn 2 事件类型:', [...new Set(turn2Evts.map((e) => e.type))].join(', '))
} else {
  console.log('无法区分 turn（可能只有一个 idle 事件）')
  console.log('所有事件类型:', [...new Set(allEvents.map((e) => e.type))].join(', '))
}

// 验证最终消息
const messages = await client.session.messages({ path: { id: sessionId } })
console.log('\n最终消息:')
for (const msg of messages.data) {
  const textParts = msg.parts.filter((p) => p.type === 'text').map((p) => p.text)
  console.log('  role=' + msg.info.role + ':', textParts.join(' '))
}

server.close()
console.log('\nDone')
