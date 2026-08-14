import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
const helper = fileURLToPath(new URL('../../../bin/claude-api-key-helper.mjs', import.meta.url))

describe('Claude API key helper', () => {
  it('writes only the internal secret to stdout', async () => {
    const { stdout, stderr } = await execFileAsync(process.execPath, [helper], {
      env: { BEECODEAI_CLAUDE_API_KEY_HELPER_VALUE: 'secret-canary' },
    })
    expect(stdout).toBe('secret-canary')
    expect(stderr).toBe('')
  })

  it('fails closed when the internal secret is absent', async () => {
    await expect(execFileAsync(process.execPath, [helper], { env: {} })).rejects.toMatchObject({
      code: 1,
    })
  })
})
