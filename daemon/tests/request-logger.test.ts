import { afterEach, describe, expect, it, vi } from 'vitest'
import { logHttpIn, logHttpOut } from '../src/request-logger'

describe('logHttpIn', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('redacts provider API keys from self-test request logs', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpIn(
      'request-id',
      'POST',
      '/api/model-provider/selfTest',
      {
        env: {
          ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
          OPENAI_API_KEY: 'openai-secret',
        },
      },
      '127.0.0.1',
    )

    const line = log.mock.calls[0]?.[0] as string
    expect(line).not.toContain('anthropic-secret')
    expect(line).not.toContain('openai-secret')
    expect(line).toContain('[REDACTED]')
  })

  it('redacts provider API keys from response logs', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpOut('request-id', 200, 1, {
      env: { OPENAI_API_KEY: 'openai-secret' },
    })

    const line = log.mock.calls[0]?.[0] as string
    expect(line).not.toContain('openai-secret')
    expect(line).toContain('[REDACTED]')
  })
})
