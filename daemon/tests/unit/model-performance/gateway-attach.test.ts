import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  attachSessionToLocalModelGateway,
  createLocalModelGatewayService,
  setActiveLocalModelGatewayService,
} from '../../../src/local-model-gateway/service'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gateway-attach-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const base = {
  originalBaseUrl: 'https://upstream.example/anthropic',
  sessionId: 1,
  taskId: 1,
  agentId: 1,
  runtimeType: 'claude',
  providerId: 1,
  modelApi: 'anthropic.messages',
  loginEnv: {},
}

describe('attachSessionToLocalModelGateway', () => {
  it('returns the provider env unchanged when the gateway is disabled', async () => {
    const result = await attachSessionToLocalModelGateway({
      ...base,
      providerEnv: { ANTHROPIC_BASE_URL: 'https://upstream.example/anthropic' },
      gatewayEnabled: false,
    })
    expect(result.token).toBeNull()
    expect(result.providerEnv.ANTHROPIC_BASE_URL).toBe('https://upstream.example/anthropic')
  })

  it('rewrites the base URL to the gateway and returns a token when enabled', async () => {
    const previous = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dir
    try {
      const service = createLocalModelGatewayService()
      setActiveLocalModelGatewayService(service)
      await service.ensureStarted()
      const result = await attachSessionToLocalModelGateway({
        ...base,
        providerEnv: { ANTHROPIC_BASE_URL: 'https://upstream.example/anthropic' },
        loginEnv: { NO_PROXY: 'env.local' },
        gatewayEnabled: true,
      })
      expect(result.token).not.toBeNull()
      expect(result.providerEnv.ANTHROPIC_BASE_URL).toContain('127.0.0.1')
      expect(result.providerEnv.NO_PROXY).toContain('127.0.0.1')
      expect(result.providerEnv.NO_PROXY).toContain('env.local')
      await service.stop()
      setActiveLocalModelGatewayService(null)
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previous
    }
  })

  it('fails open when no active gateway is registered', async () => {
    setActiveLocalModelGatewayService(null)
    const result = await attachSessionToLocalModelGateway({
      ...base,
      providerEnv: { ANTHROPIC_BASE_URL: 'https://upstream.example/anthropic' },
      gatewayEnabled: true,
    })
    expect(result.token).toBeNull()
    expect(result.providerEnv.ANTHROPIC_BASE_URL).toBe('https://upstream.example/anthropic')
  })
})
