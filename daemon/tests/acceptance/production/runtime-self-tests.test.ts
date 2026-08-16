import { describe, expect, it, vi } from 'vitest'
import {
  loadAcceptanceProviderProfiles,
  runManagedRuntimeSelfTests,
} from '../../../src/acceptance/production/runtime-self-tests'

const CLOSED_SELF_TEST_EVIDENCE = {
  commentObserved: true,
  turnCompleted: true,
  terminalClosed: true,
  statusAcked: true,
  relayDrained: true,
  daemonCleaned: true,
  hiddenRecordsDeleted: true,
} as const

describe('production managed Runtime self-tests', () => {
  it('maps the three acceptance secrets into provider env without exposing them in evidence', async () => {
    const profiles = await loadAcceptanceProviderProfiles('/secure/acceptance.env', async () =>
      [
        'ACCEPTANCE_ANTHROPIC_API_KEY=anthropic-secret',
        'ACCEPTANCE_OPENAI_API_KEY=openai-secret',
        'ACCEPTANCE_OPENAI_RESPONSE_API_KEY=response-secret',
      ].join('\n'),
    )

    expect(profiles.anthropic).toMatchObject({
      id: 'acc-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: 'deepseek-v4-pro[1m]',
      },
    })
    expect(profiles.openai).toMatchObject({
      id: 'acc-openai',
      env: { OPENAI_API_KEY: 'openai-secret', OPENAI_BASE_URL: 'https://api.deepseek.com/v1' },
    })
    expect(profiles.openaiResponses).toMatchObject({
      id: 'acc-response',
      env: {
        OPENAI_API_KEY: 'response-secret',
        OPENAI_BASE_URL: 'https://token-plan-cn.xiaomimimo.com/v1',
      },
    })
  })

  it('creates required providers once and runs manifest-derived runtimes sequentially', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    const rpc = vi.fn(
      async (_serverUrl: string, method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        if (method === 'agent/selfTest') {
          const runtime = String(params.agentId).replace('acceptance-', '')
          return {
            ok: true,
            agentComment: `nonce-${runtime}`,
            durationMs: 10,
            taskId: runtime === 'claude' ? 1 : runtime === 'codex' ? 2 : 3,
            sessionId: `session-${runtime}`,
            ...CLOSED_SELF_TEST_EVIDENCE,
          }
        }
        return { ok: true }
      },
    )
    const profiles = {
      anthropic: { id: 'acc-anthropic', env: { TOKEN: 'secret-a' } },
      openai: { id: 'acc-openai', env: { TOKEN: 'secret-b' } },
      openaiResponses: { id: 'acc-response', env: { TOKEN: 'secret-c' } },
    }

    const result = await runManagedRuntimeSelfTests({
      serverUrl: 'http://server',
      computerId: 'computer-1',
      runtimeTypes: ['claude', 'codex', 'opencode'],
      profiles,
      rpc,
    })

    expect(calls.map(({ method }) => method)).toEqual([
      'modelProvider/create',
      'modelProvider/create',
      'modelProvider/create',
      'agent/create',
      'agent/selfTest',
      'agent/create',
      'agent/selfTest',
      'agent/create',
      'agent/selfTest',
    ])
    expect(calls[3]).toEqual({
      method: 'agent/create',
      params: {
        id: 'acceptance-claude',
        computerId: 'computer-1',
        runtimeType: 'claude',
        providerId: 'acc-anthropic',
      },
    })
    expect(result.runtimeTypes).toEqual(['claude', 'codex', 'opencode'])
    expect(JSON.stringify(result)).not.toContain('secret-')
  })

  it('fails closed on the first invalid or failed Runtime outcome', async () => {
    const rpc = vi.fn(async (_url: string, method: string, params: Record<string, unknown>) => {
      if (method !== 'agent/selfTest') return { ok: true }
      if (params.agentId === 'acceptance-codex') return { ok: false }
      return {
        ok: true,
        agentComment: 'nonce',
        durationMs: 1,
        taskId: 1015,
        sessionId: 'session',
        ...CLOSED_SELF_TEST_EVIDENCE,
      }
    })

    await expect(
      runManagedRuntimeSelfTests({
        serverUrl: 'http://server',
        computerId: 'computer-1',
        runtimeTypes: ['claude', 'codex', 'opencode'],
        profiles: {
          anthropic: { id: 'a', env: {} },
          openai: { id: 'o', env: {} },
          openaiResponses: { id: 'r', env: {} },
        },
        rpc,
      }),
    ).rejects.toThrow(/codex/)
    expect(rpc).not.toHaveBeenCalledWith(
      'http://server',
      'agent/create',
      expect.objectContaining({ runtimeType: 'opencode' }),
    )
  })
})

it('rejects a success-shaped response when any closure evidence is missing or false', async () => {
  const rpc = vi.fn(async (_url: string, method: string) =>
    method === 'agent/selfTest'
      ? {
          ok: true,
          agentComment: 'nonce',
          durationMs: 1,
          taskId: 1015,
          sessionId: 'session',
          ...CLOSED_SELF_TEST_EVIDENCE,
          relayDrained: false,
        }
      : { ok: true },
  )
  await expect(
    runManagedRuntimeSelfTests({
      serverUrl: 'http://server',
      computerId: 'computer-1',
      runtimeTypes: ['claude'],
      profiles: {
        anthropic: { id: 'a', env: {} },
        openai: { id: 'o', env: {} },
        openaiResponses: { id: 'r', env: {} },
      },
      rpc,
    }),
  ).rejects.toThrow(/claude/)
})
