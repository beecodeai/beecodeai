/**
 * 验证 SSE 订阅时机：先订阅后 prompt vs 先 prompt 后订阅
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'SSE Timing Test' } })
const sessionId = session.data.id
console.log('Session ID:', sessionId)

// 测试 1：先订阅 SSE，后调用 promptAsync
console.log('\n=== 测试 1: 先订阅后 prompt ===')
const { stream: stream1 } = await client.event.subscribe()
const events1 = []

const collector1 = (async () => {
  for await (const event of stream1) {
    if (event.properties?.sessionID === sessionId || !event.properties?.sessionID) {
      events1.push(event)
    }
    if (event.type === 'session.idle') break
  }
})()

await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Test1" only.' }] },
})

await collector1
console.log('先订阅后 prompt: 收到', events1.length, '个事件')
console.log('  事件类型:', [...new Set(events1.map((e) => e.type))].join(', '))

// 测试 2：先调用 promptAsync，后订阅 SSE
console.log('\n=== 测试 2: 先 prompt 后订阅 ===')

// 先发 prompt
await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Test2" only.' }] },
})

// 等 500ms 再订阅（模拟延迟）
await new Promise((r) => setTimeout(r, 500))

const { stream: stream2 } = await client.event.subscribe()
const events2 = []

const collector2 = (async () => {
  for await (const event of stream2) {
    if (event.properties?.sessionID === sessionId || !event.properties?.sessionID) {
      events2.push(event)
    }
    if (event.type === 'session.idle') break
  }
})()

await collector2
console.log('先 prompt 后订阅: 收到', events2.length, '个事件')
console.log('  事件类型:', [...new Set(events2.map((e) => e.type))].join(', '))

// 测试 3：prompt（同步）完成后订阅
console.log('\n=== 测试 3: 同步 prompt 完成后订阅 ===')
await client.session.prompt({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Test3" only.' }] },
})
console.log('同步 prompt 完成')

// 订阅看看还有没有事件
const { stream: stream3 } = await client.event.subscribe()
const events3 = []
const collector3 = (async () => {
  for await (const event of stream3) {
    if (event.properties?.sessionID === sessionId || !event.properties?.sessionID) {
      events3.push(event)
    }
    // 3秒超时
    if (events3.length >= 5) break
  }
})()

// 超时退出
const timeout = setTimeout(() => stream3.return(), 3000)
await collector3
clearTimeout(timeout)
console.log('同步完成后订阅: 收到', events3.length, '个事件')

server.close()
console.log('\nDone')
