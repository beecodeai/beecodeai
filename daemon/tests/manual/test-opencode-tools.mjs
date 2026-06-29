/**
 * OpenCode SDK — Tool Part 结构验证
 *
 * 触发一个使用工具的对话，验证 ToolPart 的完整结构
 */

import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

async function main() {
  console.log('=== OpenCode Tool Part 验证 ===\n')

  const server = await createOpencodeServer({
    hostname: '127.0.0.1',
    port: 0,
    timeout: 15000,
  })
  console.log('Server URL:', server.url)

  const client = createOpencodeClient({ baseUrl: server.url })

  try {
    const session = await client.session.create({
      body: { title: 'Tool Test' },
    })
    const sessionId = session.data.id
    console.log('Session ID:', sessionId)

    // 使用 promptAsync + SSE 监听完整事件流
    const eventStream = await client.event.subscribe()
    const allEvents = []

    const eventCollector = (async () => {
      for await (const event of eventStream.stream) {
        const propSessionId = event.properties?.sessionID
        if (propSessionId && propSessionId !== sessionId) continue
        allEvents.push(event)
        if (event.type === 'session.idle') break
      }
    })()

    // 发送一个会触发工具调用的 prompt
    console.log('\n发送工具触发 prompt...')
    await client.session.promptAsync({
      path: { id: sessionId },
      body: {
        parts: [
          {
            type: 'text',
            text: 'List files in the current directory using the bash tool. Run: ls -la',
          },
        ],
      },
    })

    await eventCollector
    console.log('收集到', allEvents.length, '个事件\n')

    // 分析 message.part.updated 事件
    const partEvents = allEvents.filter((e) => e.type === 'message.part.updated')
    console.log('=== message.part.updated 事件详情 ===')
    for (const e of partEvents) {
      const part = e.properties?.part
      const delta = e.properties?.delta
      if (!part) continue

      console.log('\nPart type:', part.type)
      console.log('  id:', part.id)
      console.log('  sessionID:', part.sessionID)
      console.log('  messageID:', part.messageID)

      if (part.type === 'tool') {
        console.log('  callID:', part.callID)
        console.log('  tool:', part.tool)
        console.log('  state.status:', part.state.status)
        console.log('  state.input:', JSON.stringify(part.state.input))
        if (part.state.status === 'completed') {
          console.log('  state.output:', JSON.stringify(part.state.output).substring(0, 200))
          console.log('  state.title:', part.state.title)
          console.log('  state.time:', part.state.time)
        }
        if (part.state.status === 'running') {
          console.log('  state.title:', part.state.title)
          console.log('  state.time:', part.state.time)
        }
        if (part.state.status === 'error') {
          console.log('  state.error:', part.state.error)
        }
      }

      if (part.type === 'text') {
        console.log('  text:', JSON.stringify((part.text || '').substring(0, 100)))
      }

      if (part.type === 'reasoning') {
        console.log('  text:', JSON.stringify((part.text || '').substring(0, 100)))
      }

      if (delta) {
        console.log('  delta:', JSON.stringify(delta.substring(0, 60)))
      }
    }

    // 检查 message.part.delta 事件
    const deltaEvents = allEvents.filter((e) => e.type === 'message.part.delta')
    console.log('\n=== message.part.delta 事件 ===')
    console.log('共', deltaEvents.length, '个 delta 事件')
    if (deltaEvents.length > 0) {
      console.log('前 3 个 delta:')
      for (const e of deltaEvents.slice(0, 3)) {
        console.log(
          '  partID:',
          e.properties?.partID,
          'delta:',
          JSON.stringify(e.properties?.delta?.substring(0, 60)),
        )
      }
    }

    // 最终消息
    const messages = await client.session.messages({
      path: { id: sessionId },
    })
    console.log('\n=== 最终消息结构 ===')
    for (const msg of messages.data) {
      console.log('\nMessage: role=' + msg.info.role + ', id=' + msg.info.id)
      for (const part of msg.parts) {
        let desc = '  Part: ' + part.type
        if (part.type === 'text') desc += ' — ' + JSON.stringify((part.text || '').substring(0, 80))
        if (part.type === 'tool') desc += ' — ' + part.tool + ' (' + part.state?.status + ')'
        if (part.type === 'reasoning') desc += ' — reasoning'
        if (part.type === 'step-start') desc += ' — step-start'
        if (part.type === 'step-finish') desc += ' — step-finish'
        console.log(desc)
      }
    }

    console.log('\n=== 验证完成 ===')
  } finally {
    server.close()
  }
}

main().catch((err) => {
  console.error('Error:', err)
  process.exit(1)
})
