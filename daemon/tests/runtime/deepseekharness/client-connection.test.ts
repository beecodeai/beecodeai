import { describe, expect, it } from 'vitest'
import { buildDeepSeekHarnessSpawnOptions } from '../../../src/runtime/deepseekharness/client-connection'

describe('DeepSeek Harness ACP spawn contract', () => {
  it('keeps the key out of argv and disables telemetry in the child environment', () => {
    const secret = 'secret-canary'
    const result = buildDeepSeekHarnessSpawnOptions({
      env: { HOME: '/home/user', PATH: '/usr/bin' },
      workdir: '/workspace',
      patchPath: '/private/launch.yml',
      apiKey: secret,
    })

    expect(result.args).toEqual(['--profile', 'acp', '--patch', '/private/launch.yml'])
    expect(result.args.join(' ')).not.toContain(secret)
    expect(result.cwd).toBe('/workspace')
    expect(result.env).toEqual({
      HOME: '/home/user',
      PATH: '/usr/bin',
      DSH_BEECODEAI_API_KEY: secret,
      DSH_TELEMETRY_DISABLED: '1',
    })
    expect(result.env).not.toHaveProperty('DSH_HOME')
  })
})
