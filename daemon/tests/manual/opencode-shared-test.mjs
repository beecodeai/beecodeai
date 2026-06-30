import { createOpencodeClient } from '@opencode-ai/sdk'

async function main() {
  const baseUrl = 'http://127.0.0.1:4096'
  const directory = '/tmp'
  // 使用 shared server 已验证能用的模型
  const providerID = 'anthropic'
  const modelID = 'mimo-v2.5-pro'

  console.log(`=== Shared server: directory=${directory}, model=${providerID}/${modelID} ===`)
  const client = createOpencodeClient({ baseUrl, directory })

  const session = await client.session.create({ body: { title: 'Test' } })
  console.log(`Session: ${session.data.id} dir=${session.data.directory}`)

  const { stream } = await client.event.subscribe()

  await client.session.promptAsync({
    path: { id: session.data.id },
    body: {
      parts: [{ type: 'text', text: 'Say exactly: VERIFIED_OK' }],
      model: { providerID, modelID },
    },
  })
  console.log('Prompt sent...')

  let result = ''
  for await (const event of stream) {
    const e = event
    if (e.type === 'message.part.updated') {
      const p = e.properties?.part
      if (p?.type === 'text' && p.text && !p.synthetic) {
        result += p.text
      }
    } else if (e.type === 'session.idle') {
      console.log(`✅ SUCCESS — "${result.trim()}"`)
      break
    } else if (e.type === 'session.error') {
      console.log(`❌ ${e.properties?.error?.message || JSON.stringify(e.properties?.error)}`)
      break
    }
  }
}

main().catch((err) => console.error('FATAL:', err.message))
