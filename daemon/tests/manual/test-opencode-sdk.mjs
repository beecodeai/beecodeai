/**
 * OpenCode SDK 实际验证脚本
 *
 * 测试内容：
 * 1. createOpencodeServer — 启动 OpenCode server
 * 2. createOpencodeClient — 创建客户端
 * 3. session.create — 创建会话
 * 4. session.prompt — 发送消息（同步模式）
 * 5. event.subscribe — SSE 事件流
 * 6. session.messages — 获取历史消息
 * 7. promptAsync — 异步模式 + SSE 监听
 */

import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

async function main() {
  console.log('=== OpenCode SDK 验证 ===\n')

  // 1. 启动 OpenCode server
  console.log('1. 启动 OpenCode server...')
  const server = await createOpencodeServer({
    hostname: '127.0.0.1',
    port: 0,
    timeout: 15000,
  })
  console.log('   Server URL:', server.url)

  // 2. 创建客户端
  console.log('\n2. 创建客户端...')
  const client = createOpencodeClient({ baseUrl: server.url })
  console.log('   客户端创建成功')

  try {
    // 3. 创建会话
    console.log('\n3. 创建会话...')
    const session = await client.session.create({
      body: { title: 'SDK Test Session' },
    })
    console.log('   Session ID:', session.data.id)
    console.log('   Session title:', session.data.title)

    const sessionId = session.data.id

    // 4. 测试 session.messages（空会话）
    console.log('\n4. 获取历史消息（空会话）...')
    const messages = await client.session.messages({
      path: { id: sessionId },
    })
    console.log('   消息数量:', messages.data.length)

    // 5. 测试 session.prompt（同步模式）
    console.log('\n5. 发送消息（同步模式）...')
    console.log('   发送中，请稍候...')
    const startTime = Date.now()

    const promptResult = await client.session.prompt({
      path: { id: sessionId },
      body: {
        parts: [
          { type: 'text', text: 'Reply with exactly: "Hello from OpenCode!" and nothing else.' },
        ],
      },
    })

    const elapsed = Date.now() - startTime
    console.log('   耗时:', elapsed, 'ms')
    console.log('   返回 info.role:', promptResult.data.info.role)
    console.log('   返回 parts 数量:', promptResult.data.parts.length)

    // 打印 parts 详情
    for (const part of promptResult.data.parts) {
      if (part.type === 'text') {
        console.log('   Part: text —', JSON.stringify(part.text.substring(0, 100)))
      } else if (part.type === 'tool') {
        console.log('   Part: tool — tool:', part.tool, 'state:', part.state.status)
      } else if (part.type === 'reasoning') {
        console.log('   Part: reasoning —', JSON.stringify(part.text.substring(0, 80)))
      } else if (part.type === 'step-start') {
        console.log('   Part: step-start')
      } else if (part.type === 'step-finish') {
        console.log('   Part: step-finish — reason:', part.reason, 'cost:', part.cost)
      } else {
        console.log('   Part:', part.type, '—', JSON.stringify(part).substring(0, 100))
      }
    }

    // 6. 再次获取历史消息（应该有消息了）
    console.log('\n6. 获取历史消息（有消息后）...')
    const messagesAfter = await client.session.messages({
      path: { id: sessionId },
    })
    console.log('   消息数量:', messagesAfter.data.length)
    for (const msg of messagesAfter.data) {
      console.log('   Message: role=' + msg.info.role + ', parts=' + msg.parts.length)
      for (const part of msg.parts) {
        console.log('     Part type:', part.type)
      }
    }

    // 7. 测试 SSE 事件流
    console.log('\n7. 测试 SSE 事件流...')
    // event.subscribe() 返回 Promise<{stream: AsyncGenerator}>，需要 await
    const eventStreamResult = await client.event.subscribe()
    let eventCount = 0
    const eventTypes = new Map()

    // 收集事件（最多 3 秒）
    const collectPromise = new Promise((resolve) => {
      const timeout = setTimeout(() => {
        resolve()
      }, 3000)

      ;(async () => {
        for await (const event of eventStreamResult.stream) {
          eventCount++
          const count = eventTypes.get(event.type) || 0
          eventTypes.set(event.type, count + 1)
          if (eventCount >= 30) {
            clearTimeout(timeout)
            resolve()
            break
          }
        }
      })()
    })

    await collectPromise
    console.log('   收集到', eventCount, '个事件')
    console.log('   事件类型分布:')
    for (const [type, count] of eventTypes) {
      console.log('     ' + type + ':', count)
    }

    // 8. 测试 promptAsync（异步模式）+ SSE 监听
    console.log('\n8. 测试 promptAsync + SSE 监听...')

    // 先订阅事件
    const asyncEventStream = await client.event.subscribe()
    const asyncEvents = []

    // 后台收集事件
    const eventCollector = (async () => {
      for await (const event of asyncEventStream.stream) {
        // 只收集当前 session 相关的事件
        const propSessionId = event.properties?.sessionID
        if (propSessionId && propSessionId !== sessionId) {
          continue
        }
        asyncEvents.push(event)
        // 找到 session.idle 事件时停止
        if (event.type === 'session.idle') {
          break
        }
      }
    })()

    // 发送异步 prompt
    const asyncResult = await client.session.promptAsync({
      path: { id: sessionId },
      body: {
        parts: [{ type: 'text', text: 'Reply with exactly: "Async response" and nothing else.' }],
      },
    })
    console.log('   promptAsync 返回状态:', asyncResult.response.status)

    // 等待事件收集完成（最多 30 秒）
    const asyncTimeout = setTimeout(() => {
      console.log('   [WARN] 事件收集超时(30s)')
    }, 30000)

    await eventCollector
    clearTimeout(asyncTimeout)

    console.log('   收集到', asyncEvents.length, '个异步事件')
    const asyncEventTypes = new Map()
    for (const e of asyncEvents) {
      const count = asyncEventTypes.get(e.type) || 0
      asyncEventTypes.set(e.type, count + 1)
    }
    console.log('   事件类型分布:')
    for (const [type, count] of asyncEventTypes) {
      console.log('     ' + type + ':', count)
    }

    // 检查 message.part.updated 事件中的 Part 类型
    const partEvents = asyncEvents.filter((e) => e.type === 'message.part.updated')
    console.log('   message.part.updated 事件中的 Part 类型:')
    for (const e of partEvents) {
      const part = e.properties?.part
      if (part) {
        let desc = '     Part type: ' + part.type
        if (part.type === 'text') desc += ' — ' + JSON.stringify((part.text || '').substring(0, 60))
        if (part.type === 'reasoning') desc += ' — reasoning'
        if (part.type === 'tool') desc += ' — ' + part.tool + ' (' + part.state?.status + ')'
        if (part.type === 'step-start') desc += ' — step-start'
        if (part.type === 'step-finish') desc += ' — step-finish'
        console.log(desc)
      }
    }

    // 最终获取消息
    const messagesFinal = await client.session.messages({
      path: { id: sessionId },
    })
    console.log('   最终消息数量:', messagesFinal.data.length)

    console.log('\n=== 验证完成 ===')
  } finally {
    // 关闭 server
    console.log('\n关闭 server...')
    server.close()
    console.log('Done.')
  }
}

main().catch((err) => {
  console.error('Error:', err)
  process.exit(1)
})
