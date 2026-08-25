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
      '/api/modelProvider/selfTest',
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

  it('redacts the complete providerEnv including provider endpoint and model', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpIn(
      'request-id',
      'POST',
      '/api/session/start',
      {
        sessionId: 7,
        providerEnv: {
          ANTHROPIC_BASE_URL: 'https://provider.example.test',
          ANTHROPIC_MODEL: 'private-model-name',
          ANTHROPIC_AUTH_TOKEN: 'provider-secret',
        },
      },
      '127.0.0.1',
    )

    const line = log.mock.calls[0]?.[0] as string
    expect(line).toContain('sessionId')
    expect(line).not.toContain('provider.example.test')
    expect(line).not.toContain('private-model-name')
    expect(line).not.toContain('provider-secret')
    expect(line).toContain('providerEnv')
    expect(line).toContain('[REDACTED]')
  })

  it('redactBody=true 时请求日志不输出 envText 内容', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpIn(
      'request-id',
      'POST',
      '/api/credential/update',
      { id: 'c1', envText: 'SUPER_SECRET_TOKEN=xyz', files: [] },
      '127.0.0.1',
      true,
    )

    const line = log.mock.calls[0]?.[0] as string
    expect(line).not.toContain('SUPER_SECRET_TOKEN')
    expect(line).not.toContain('xyz')
    expect(line).toContain('bodyBytes=')
    // 无 body 预览输出
    expect(line).not.toContain('body=')
  })

  it('redactBody=true 时响应日志不输出文件内容', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpOut(
      'request-id',
      200,
      1,
      {
        id: 'c1',
        envText: 'K=V',
        files: [{ name: 'sa.json', content: 'secret-body', contentEncoding: 'utf8' }],
      },
      undefined,
      true,
    )

    const line = log.mock.calls[0]?.[0] as string
    expect(line).not.toContain('secret-body')
    expect(line).not.toContain('K=V')
    expect(line).toContain('respBytes=')
    expect(line).not.toContain('body=')
  })

  it('redactBody=false 时保持原有 preview 行为', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logHttpIn('request-id', 'POST', '/api/credential/list', { a: 1 }, '127.0.0.1', false)

    const line = log.mock.calls[0]?.[0] as string
    expect(line).toContain('body=')
    expect(line).toContain('a')
  })
})
