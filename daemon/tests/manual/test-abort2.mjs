/**
 * 验证 session.abort 行为 — 带超时
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'Abort Test' } })
const sessionId = session.data.id
console.log('Session ID:', sessionId)

// Turn 1: 正常完成
console.log('\n--- Turn 1: 正常完成 ---')
const { stream: s1 } = await client.event.subscribe()
await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Reply "Turn1" only.' }] },
})
for await (const e of s1) {
  if (e.properties?.sessionID !== sessionId) continue
  if (e.type === 'session.idle') break
}
console.log('Turn 1 完成')

// Turn 2: 发送后立即 abort
console.log('\n--- Turn 2: 发送后 abort ---')
const { stream: s2 } = await client.event.subscribe()
await client.session.promptAsync({
  path: { id: sessionId },
  body: {
    parts: [
      { type: 'text', text: 'Write a very long 20-sentence story about a cat. Take your time.' },
    ],
  },
})

// 等 500ms 让它开始处理
await new Promise((r) => setTimeout(r, 500))

// abort
console.log('发送 abort...')
try {
  const abortResult = await client.session.abort({ path: { id: sessionId } })
  console.log('abort 结果:', abortResult.data)
} catch (err) {
  console.log('abort 失败:', err.message)
}

// 消费剩余事件（带超时）
const s2Events = []
const s2Done = new Promise((resolve) => {
  const timeout = setTimeout(() => {
    console.log('SSE 消费超时(10s)')
    s2.return()
    resolve()
  }, 10000)
  ;(async () => {
    for await (const e of s2) {
      if (e.properties?.sessionID !== sessionId) continue
      s2Events.push(e.type)
      if (e.type === 'session.idle') {
        clearTimeout(timeout)
        resolve()
        break
      }
    }
  })()
})
await s2Done
console.log('Turn 2 事件:', s2Events)

// Turn 3: abort 后能否继续 prompt？
console.log('\n--- Turn 3: abort 后继续 prompt ---')
try {
  const { stream: s3 } = await client.event.subscribe()
  await client.session.promptAsync({
    path: { id: sessionId },
    body: { parts: [{ type: 'text', text: 'Reply "Turn3" only.' }] },
  })

  let turn3Ok = false
  const s3Done = new Promise((resolve) => {
    const timeout = setTimeout(() => {
      console.log('Turn 3 超时(30s)')
      s3.return()
      resolve()
    }, 30000)
    ;(async () => {
      for await (const e of s3) {
        if (e.properties?.sessionID !== sessionId) continue
        if (e.type === 'session.idle') {
          turn3Ok = true
          clearTimeout(timeout)
          resolve()
          break
        }
      }
    })()
  })
  await s3Done
  console.log('Turn 3 完成:', turn3Ok)
} catch (err) {
  console.log('Turn 3 失败:', err.message)
}

// 最终消息
const messages = await client.session.messages({ path: { id: sessionId } })
console.log('\n最终消息:')
for (const msg of messages.data) {
  const textParts = msg.parts.filter((p) => p.type === 'text').map((p) => p.text)
  console.log('  role=' + msg.info.role + ':', textParts.join(' ').substring(0, 80))
}

server.close()
console.log('\nDone')
