import { describe, expect, it } from 'vitest'
import {
  agentModelOptionsResponse,
  runtimeCredentialClientResponse,
  runtimeInfoClientResponse,
  runtimeInfoResponse,
  runtimeProbeClientResponse,
  sessionStatusResponse,
} from '../src/transient-schemas'

describe('session status transient schema', () => {
  it('accepts the immutable checkpoint fact for active and inactive Sessions', () => {
    const checkpoint = {
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      taskId: 1013,
      agentId: 603396,
    }
    expect(
      sessionStatusResponse.parse({
        sessions: [
          {
            sessionId: 335153,
            runtimePresent: true,
            lastStatus: 'idle',
            workdir: '/runtime/workdir',
            checkpoint,
          },
          {
            sessionId: 549306,
            runtimePresent: false,
            lastStatus: 'not_running',
            checkpoint: null,
          },
        ],
      }),
    ).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/workdir',
          checkpoint,
        },
        {
          sessionId: 549306,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint: null,
        },
      ],
    })
  })

  it('rejects status items that omit the checkpoint fact', () => {
    expect(() =>
      sessionStatusResponse.parse({
        sessions: [
          {
            sessionId: 335153,
            runtimePresent: false,
            lastStatus: 'not_running',
          },
        ],
      }),
    ).toThrow()
  })
})

describe('runtime info transient schema', () => {
  const item = {
    type: 'claude',
    supportsBuiltinModels: true,
    included: true,
    deliveryLevel: 'required' as const,
    execution: 'externalProduct' as const,
    registered: true,
    availability: 'available' as const,
    installable: true,
    installing: false,
    version: '2.1.289',
  }

  it('accepts latestVersion and updateAvailable from the daemon', () => {
    const parsed = runtimeInfoResponse.parse({
      items: [{ ...item, latestVersion: '2.1.300', updateAvailable: true }],
    })
    expect(parsed.items[0]).toMatchObject({ latestVersion: '2.1.300', updateAvailable: true })
  })

  it('forwards the update fields to the client without a display name', () => {
    const parsed = runtimeInfoClientResponse.parse({
      items: [{ ...item, latestVersion: '2.1.300', updateAvailable: true }],
    })
    expect(parsed.items[0]).toMatchObject({ latestVersion: '2.1.300', updateAvailable: true })
  })
})

describe('runtime engine credential schemas', () => {
  const item = {
    type: 'codex',
    supportsBuiltinModels: true,
    included: true,
    deliveryLevel: 'required' as const,
    execution: 'externalProduct' as const,
    registered: true,
    availability: 'available' as const,
    installable: true,
    installing: false,
  }
  const credential = {
    state: 'configured' as const,
    origin: 'config' as const,
    modelId: 'gpt-5.6-sol',
    modelApi: 'openai.responses' as const,
    baseUrl: 'https://relay.example/v1',
    canFetchKey: true,
  }

  it('forwards credential on the strict client item and rejects unknown fields', () => {
    const parsed = runtimeInfoClientResponse.parse({
      items: [{ ...item, credential }],
    })
    expect(parsed.items[0].credential).toEqual(credential)
    expect(() =>
      runtimeInfoClientResponse.parse({
        items: [{ ...item, credential: { ...credential, secret: 'leak' } }],
      }),
    ).toThrow()
  })

  it('keeps defaultModelApi optional for old daemons', () => {
    const base = {
      modelApis: ['anthropic.messages'],
      builtinModels: {
        supported: true,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: '',
      },
      reasoningEfforts: [null],
    }
    expect(agentModelOptionsResponse.parse(base)).not.toHaveProperty('defaultModelApi')
    expect(
      agentModelOptionsResponse.parse({ ...base, defaultModelApi: 'anthropic.messages' }),
    ).toMatchObject({ defaultModelApi: 'anthropic.messages' })
  })

  it('parses credential secret and probe union', () => {
    expect(
      runtimeCredentialClientResponse.parse({
        credential: {
          apiKey: 'sk-x',
          baseUrl: null,
          modelId: 'm',
          modelApi: 'openai.chat',
        },
      }),
    ).toMatchObject({ credential: { apiKey: 'sk-x' } })
    expect(runtimeProbeClientResponse.parse({ ok: true, latencyMs: 3 })).toEqual({
      ok: true,
      latencyMs: 3,
    })
    expect(
      runtimeProbeClientResponse.parse({ ok: false, code: 'LoginExpired', latencyMs: 3 }),
    ).toMatchObject({ ok: false, code: 'LoginExpired' })
    expect(() =>
      runtimeProbeClientResponse.parse({ ok: false, code: 'Nope', latencyMs: 3 }),
    ).toThrow()
  })
})
