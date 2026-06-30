import { createOpencodeClient, createOpencodeServer } from '@opencode-ai/sdk'

async function main() {
  const providerID = 'anthropic'
  const modelID = 'mimo-v2.5-pro'
  const apiKey = 'tp-REDACTED'
  const baseURL = 'https://token-plan-cn.xiaomimimo.com/anthropic/v1' // ← 修正 URL

  console.log(`=== Per-agent server with config test ===`)

  const { url, close } = await createOpencodeServer({
    port: 0,
    timeout: 15000,
    config: {
      model: `${providerID}/${modelID}`,
      provider: { [providerID]: { options: { apiKey, baseURL } } },
    },
  })
  console.log(`Server: ${url}`)

  try {
    const client = createOpencodeClient({ baseUrl: url, directory: '/tmp' })
    const session = await client.session.create({ body: { title: 'Test' } })
    console.log(`Session: ${session.data.id} dir=${session.data.directory}`)

    const { stream } = await client.event.subscribe()

    await client.session.promptAsync({
      path: { id: session.data.id },
      body: {
        parts: [{ type: 'text', text: 'Say exactly: PER_AGENT_OK' }],
        model: { providerID, modelID },
      },
    })
    console.log('Waiting...')

    let result = ''
    for await (const event of stream) {
      const e = event
      if (e.type === 'message.part.updated') {
        const p = e.properties?.part
        if (p?.type === 'text' && p.text && !p.synthetic) result += p.text
      } else if (e.type === 'session.idle') {
        console.log(`✅ "${result.trim()}"`)
        break
      } else if (e.type === 'session.error') {
        console.log(`❌ ${e.properties?.error?.message || JSON.stringify(e.properties?.error)}`)
        break
      }
    }
  } finally {
    close()
  }
}

main().catch((err) => {
  console.error('FATAL:', err.message)
  process.exit(1)
})
