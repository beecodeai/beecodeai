/**
 * 验证 TextPart 累积行为 — glm52 的问题 2
 */
import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

const server = await createOpencodeServer({ hostname: '127.0.0.1', port: 0, timeout: 15000 })
const client = createOpencodeClient({ baseUrl: server.url })

const session = await client.session.create({ body: { title: 'Text Accum Test' } })
const sessionId = session.data.id

const { stream } = await client.event.subscribe()

await client.session.promptAsync({
  path: { id: sessionId },
  body: { parts: [{ type: 'text', text: 'Write a 3-sentence story about a cat.' }] },
})

// 收集所有 text part 更新
const textUpdates = []
for await (const event of stream) {
  if (event.properties?.sessionID !== sessionId) continue
  if (event.type === 'message.part.updated') {
    const part = event.properties.part
    if (part?.type === 'text') {
      textUpdates.push({
        id: part.id,
        textLen: part.text?.length || 0,
        text: part.text,
        hasTimeEnd: !!part.time?.end,
      })
    }
  }
  if (event.type === 'session.idle') break
}

console.log('TextPart 更新次数:', textUpdates.length)
console.log('\n详细更新:')
for (let i = 0; i < textUpdates.length; i++) {
  const u = textUpdates[i]
  console.log(`  [${i}] id=${u.id} len=${u.textLen} hasTimeEnd=${u.hasTimeEnd}`)
  console.log(`       text: ${JSON.stringify(u.text?.substring(0, 80))}`)
}

// 验证是否累积
const uniqueTexts = [...new Set(textUpdates.map((u) => u.text))]
console.log('\n去重后文本数:', uniqueTexts.length)
console.log('是否累积（多次更新同一 part）:', textUpdates.length > 1 ? '是' : '否')

server.close()
