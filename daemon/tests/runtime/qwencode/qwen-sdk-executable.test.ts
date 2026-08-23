import { fileURLToPath } from 'node:url'
import { query } from '@qwen-code/sdk'
import { describe, expect, it } from 'vitest'

async function* emptyInput() {}

describe('Qwen SDK executable resolution', () => {
  it('accepts the BeeCodeAI node: executable prefix', async () => {
    const fixture = fileURLToPath(
      new URL('../../fixtures/qwen-sdk-node-prefix.mjs', import.meta.url),
    )

    const q = query({
      prompt: emptyInput(),
      options: {
        pathToQwenExecutable: `node:${fixture}`,
      },
    })

    await q.initialized
    for await (const _message of q) {
      // The fixture emits only the SDK initialization response.
    }
    expect(q).toBeDefined()
    await q.close()
  })
})
