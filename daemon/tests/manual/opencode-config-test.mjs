import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

// 使用本地 dbg provider
const CONFIG = {
  provider: 'anthropic',
  apiKey: '0123456789abcdef0123456789abcdef.TESTONLYFAKE0000',
  baseURL: 'http://127.0.0.1:8125/api/anthropic',
  model: 'glm-4.7',
}

async function main() {
  console.log(`=== Per-agent opencode server test ===`)
  console.log(`Config: ${CONFIG.provider}/${CONFIG.model} @ ${CONFIG.baseURL}`)

  const { url, close } = await createOpencodeServer({
    port: 0,
    timeout: 15000,
    config: {
      model: `${CONFIG.provider}/${CONFIG.model}`,
      provider: {
        [CONFIG.provider]: {
          options: {
            apiKey: CONFIG.apiKey,
            baseURL: CONFIG.baseURL,
          },
        },
      },
    },
  })
  console.log(`✅ Server: ${url}`)

  try {
    // 测试 directory=/tmp
    const client = createOpencodeClient({ baseUrl: url, directory: '/tmp' })
    const session = await client.session.create({ body: { title: 'Per-agent test' } })
    console.log(`Session: ${session.data.id} directory=${session.data.directory}`)

    const { stream } = await client.event.subscribe()

    await client.session.promptAsync({
      path: { id: session.data.id },
      body: {
        parts: [{ type: 'text', text: 'say OK' }],
        model: { providerID: CONFIG.provider, modelID: CONFIG.model },
        noReply: true,
      },
    })

    let found = false
    for await (const event of stream) {
      const e = event
      if (e.type === 'message.part.updated') {
        const p = e.properties?.part
        if (p?.type === 'text' && p.text?.includes('OK')) {
          console.log(`✅ Agent said: "${p.text.trim()}"`)
          found = true
        }
      } else if (e.type === 'session.idle') {
        console.log(found ? '✅ PASS' : '⚠️ Agent finished without OK')
        break
      } else if (e.type === 'session.error') {
        console.log(`❌ ${e.properties?.error?.message || 'unknown'}`)
        break
      }
    }
  } finally {
    close()
    console.log('Done')
  }
}

main().catch((err) => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
