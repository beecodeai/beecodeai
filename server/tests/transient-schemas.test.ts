import { describe, expect, it } from 'vitest'
import {
  agentModelOptionsResponse,
  codeBuddyAuthLogoutResponse,
  codeBuddyAuthStatusResponse,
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

  it('keeps builtinModels.status optional and only accepts the five known values', () => {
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
    expect(agentModelOptionsResponse.parse(base).builtinModels).not.toHaveProperty('status')
    for (const status of ['ok', 'logged-out', 'not-installed', 'read-failed', 'empty']) {
      expect(
        agentModelOptionsResponse.parse({
          ...base,
          builtinModels: { ...base.builtinModels, status },
        }).builtinModels.status,
      ).toBe(status)
    }
    expect(() =>
      agentModelOptionsResponse.parse({
        ...base,
        builtinModels: { ...base.builtinModels, status: 'unknown' },
      }),
    ).toThrow()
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

describe('CodeBuddy auth transient schemas', () => {
  it('keeps the link expiry and the raw error detail from the daemon', () => {
    expect(
      codeBuddyAuthStatusResponse.parse({
        status: 'failed',
        linkExpiresAt: 1_800_000_000_000,
        error: 'CodeBuddy 登录未完成，请重试',
        errorDetail: 'Authentication failed',
      }),
    ).toEqual({
      status: 'failed',
      linkExpiresAt: 1_800_000_000_000,
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
  })

  it('drops an unknown status field instead of failing the whole response', () => {
    expect(codeBuddyAuthStatusResponse.parse({ status: 'pending', futureField: 1 })).toEqual({
      status: 'pending',
    })
  })

  it('returns a strict logout result', () => {
    expect(codeBuddyAuthLogoutResponse.parse({ loggedOut: true })).toEqual({ loggedOut: true })
    expect(codeBuddyAuthLogoutResponse.safeParse({ loggedOut: true, extra: 1 }).success).toBe(false)
  })
})

describe('runtimeInfo login field', () => {
  const base = {
    type: 'codebuddy',
    supportsBuiltinModels: true,
    included: true,
    deliveryLevel: 'required' as const,
    execution: 'externalProduct' as const,
    registered: true,
    availability: 'available' as const,
    installable: true,
    installing: false,
    login: { state: 'logged-in' as const, accountName: '测试昵称' },
  }

  it('passes the inbound login state through to the client response', () => {
    const inbound = runtimeInfoResponse.parse({ items: [base] })
    expect(inbound.items[0]?.login).toEqual({ state: 'logged-in', accountName: '测试昵称' })
    expect(runtimeInfoClientResponse.parse(inbound).items[0]?.login).toEqual({
      state: 'logged-in',
      accountName: '测试昵称',
    })
  })

  it('passes optional reasoningEffortOptions through builtin model items', () => {
    const baseOptions = {
      modelApis: ['google.generative-ai'],
      builtinModels: {
        supported: true,
        loggedIn: true,
        status: 'ok',
        account: null,
        items: [
          { value: '', displayName: '默认模型', description: '使用该编程引擎自身登录与默认模型' },
          {
            value: 'gemini-4-carbon',
            displayName: 'Gemini 4 Carbon',
            description: '',
            reasoningEffortOptions: ['low', 'medium', 'high'],
          },
          {
            value: 'gemini-pro-orchestrator-neon',
            displayName: 'Orchestrator (Neon)',
            description: '',
            reasoningEffortOptions: [],
          },
        ],
        emptyMessage: '',
      },
      reasoningEfforts: [null, 'low', 'medium', 'high'],
    }
    const parsed = agentModelOptionsResponse.parse(baseOptions)
    expect(parsed.builtinModels.items[1]?.reasoningEffortOptions).toEqual(['low', 'medium', 'high'])
    expect(parsed.builtinModels.items[2]?.reasoningEffortOptions).toEqual([])
    expect(parsed.builtinModels.items[0]).not.toHaveProperty('reasoningEffortOptions')
  })

  it('accepts a null account name and rejects unknown login fields on the way out', () => {
    expect(
      runtimeInfoResponse.parse({
        items: [{ ...base, login: { state: 'none', accountName: null } }],
      }).items[0]?.login,
    ).toEqual({ state: 'none', accountName: null })

    const parsed = runtimeInfoResponse.parse({
      items: [{ ...base, login: { state: 'none', accountName: null, token: 'secret' } }],
    })
    expect(parsed.items[0]?.login).toEqual({ state: 'none', accountName: null })
  })
})
