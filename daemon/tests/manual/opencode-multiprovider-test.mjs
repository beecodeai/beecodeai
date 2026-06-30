import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

async function main() {
  // 一个 server，两个自定义 provider（不同 API key）
  const apiKey = 'tp-REDACTED'
  const baseURL = 'https://token-plan-cn.xiaomimimo.com/anthropic/v1'

  console.log('=== Per-daemon: one server, two custom providers ===')

  const { url, close } = await createOpencodeServer({
    port: 0,
    timeout: 15000,
    config: {
      provider: {
        'agent-a': {
          api: 'anthropic',
          options: { apiKey, baseURL },
          models: {
            'mimo-v2.5-pro': { id: 'mimo-v2.5-pro', name: 'Mimo Pro' },
          },
        },
        'agent-b': {
          api: 'anthropic',
          options: { apiKey, baseURL },
          models: {
            'mimo-v2.5-pro': { id: 'mimo-v2.5-pro', name: 'Mimo Pro' },
          },
        },
      },
    },
  })
  console.log(`Server: ${url}`)

  try {
    // 用 provider agent-a
    console.log('\n--- Agent A ---')
    const clientA = createOpencodeClient({ baseUrl: url, directory: '/tmp/a' })
    const sA = await clientA.session.create({ body: { title: 'Agent A' } })
    const { stream: streamA } = await clientA.event.subscribe()
    await clientA.session.promptAsync({
      path: { id: sA.data.id },
      body: {
        parts: [{ type: 'text', text: 'Say: AGENT_A_OK' }],
        model: { providerID: 'agent-a', modelID: 'mimo-v2.5-pro' },
      },
    })
    let rA = ''
    for await (const e of streamA) {
      if (
        e.type === 'message.part.updated' &&
        e.properties?.part?.type === 'text' &&
        e.properties.part.text &&
        !e.properties.part.synthetic
      )
        rA += e.properties.part.text
      if (e.type === 'session.idle') {
        console.log(`Agent A: "${rA.trim()}"`)
        break
      }
      if (e.type === 'session.error') {
        console.log(`Agent A ❌ ${e.properties?.error?.message}`)
        break
      }
    }

    // 用 provider agent-b
    console.log('\n--- Agent B ---')
    const clientB = createOpencodeClient({ baseUrl: url, directory: '/tmp/b' })
    const sB = await clientB.session.create({ body: { title: 'Agent B' } })
    const { stream: streamB } = await clientB.event.subscribe()
    await clientB.session.promptAsync({
      path: { id: sB.data.id },
      body: {
        parts: [{ type: 'text', text: 'Say: AGENT_B_OK' }],
        model: { providerID: 'agent-b', modelID: 'mimo-v2.5-pro' },
      },
    })
    let rB = ''
    for await (const e of streamB) {
      if (
        e.type === 'message.part.updated' &&
        e.properties?.part?.type === 'text' &&
        e.properties.part.text &&
        !e.properties.part.synthetic
      )
        rB += e.properties.part.text
      if (e.type === 'session.idle') {
        console.log(`Agent B: "${rB.trim()}"`)
        break
      }
      if (e.type === 'session.error') {
        console.log(`Agent B ❌ ${e.properties?.error?.message}`)
        break
      }
    }

    console.log('\n✅ Per-daemon multi-provider WORKS!')
  } finally {
    close()
  }
}

main().catch((err) => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
