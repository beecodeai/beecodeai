import { describe, expect, it, vi } from 'vitest'
import { LIFECYCLE_SCENARIOS } from '../../../src/acceptance/production/lifecycle-matrix'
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
        'ACCEPTANCE_ANTHROPIC_BASE_URL=https://anthropic.example/v1',
        'ACCEPTANCE_ANTHROPIC_MODEL=anthropic-model',
        'ACCEPTANCE_OPENAI_API_KEY=openai-secret',
        'ACCEPTANCE_OPENAI_BASE_URL=https://openai.example/v1',
        'ACCEPTANCE_OPENAI_MODEL=openai-model',
        'ACCEPTANCE_OPENAI_RESPONSE_API_KEY=response-secret',
        'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL=https://response.example/v1',
        'ACCEPTANCE_OPENAI_RESPONSE_MODEL=response-model',
      ].join('\n'),
    )

    expect(profiles.anthropic).toMatchObject({
      id: 'acc-anthropic',
      env: {
        ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
        ANTHROPIC_BASE_URL: 'https://anthropic.example/v1',
        ANTHROPIC_MODEL: 'anthropic-model',
      },
    })
    expect(profiles.openai).toMatchObject({
      id: 'acc-openai',
      env: {
        OPENAI_API_KEY: 'openai-secret',
        OPENAI_BASE_URL: 'https://openai.example/v1',
        OPENAI_MODEL: 'openai-model',
      },
    })
    expect(profiles.openaiResponses).toMatchObject({
      id: 'acc-response',
      env: {
        OPENAI_API_KEY: 'response-secret',
        OPENAI_BASE_URL: 'https://response.example/v1',
        OPENAI_MODEL: 'response-model',
      },
    })
  })

  it('creates required providers once and runs manifest-derived runtimes sequentially', async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = []
    let providerIndex = 0
    const agentRuntime = new Map<number, string>()
    const rpc = vi.fn(
      async (_serverUrl: string, method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        if (method === 'modelProvider/create')
          return { id: [774688, 879680, 753370][providerIndex++] }
        if (method === 'agent/create') {
          const id = 603396 + agentRuntime.size
          agentRuntime.set(id, String(params.runtimeType))
          return { id }
        }
        if (method === 'agent/selfTest') {
          const runtime = agentRuntime.get(Number(params.agentId))!
          return {
            ok: true,
            agentComment: `nonce-${runtime}`,
            durationMs: 10,
            taskId: runtime === 'claude' ? 1 : runtime === 'codex' ? 2 : 3,
            sessionId: runtime === 'claude' ? 335153 : runtime === 'codex' ? 335154 : 335155,
            ...CLOSED_SELF_TEST_EVIDENCE,
          }
        }
        return { ok: true }
      },
    )
    const profiles = {
      anthropic: { id: 774688, env: { TOKEN: 'secret-a' } },
      openai: { id: 'acc-openai', env: { TOKEN: 'secret-b' } },
      openaiResponses: { id: 'acc-response', env: { TOKEN: 'secret-c' } },
    }

    const result = await runManagedRuntimeSelfTests({
      serverUrl: 'http://server',
      computerId: 248727,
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
    ])
    expect(calls[3]).toEqual({
      method: 'agent/create',
      params: {
        name: 'Acceptance claude',
        computerId: 248727,
        runtimeType: 'claude',
        providerId: 774688,
      },
    })
    expect(result.runtimeTypes).toEqual(['claude', 'codex', 'opencode'])
    expect(result.results[2]).toMatchObject({
      runtimeType: 'opencode',
      selfTest: 'skipped-git-worktree-required',
    })
    expect(result.results[0]?.lifecycle).toEqual({
      startup: true,
      firstTurn: true,
      multiTurn: false,
      toolCall: false,
      interrupt: false,
      lazyResume: false,
      close: true,
      workerCrash: false,
      daemonCrash: false,
      zeroResidual: false,
    })
    expect(JSON.stringify(result)).not.toContain('secret-')
  })

  it('creates formal acceptance agents without running duplicate self-tests', async () => {
    let generatedId = 700000
    const rpc = vi.fn(async (_url: string, method: string) => {
      if (method === 'modelProvider/create' || method === 'agent/create')
        return { id: ++generatedId }
      throw new Error(`Unexpected RPC: ${method}`)
    })

    const result = await runManagedRuntimeSelfTests({
      serverUrl: 'http://server',
      computerId: 248727,
      runtimeTypes: ['claude', 'opencode'],
      profiles: {
        anthropic: { id: 'a', env: {} },
        openai: { id: 'o', env: {} },
        openaiResponses: { id: 'r', env: {} },
      },
      rpc,
      performSelfTest: false,
    })

    expect(rpc).not.toHaveBeenCalledWith('http://server', 'agent/selfTest', expect.anything())
    expect(result.results).toEqual([
      expect.objectContaining({
        runtimeType: 'claude',
        selfTest: 'not-run-formal',
        lifecycle: Object.fromEntries(LIFECYCLE_SCENARIOS.map((scenario) => [scenario, false])),
      }),
      expect.objectContaining({
        runtimeType: 'opencode',
        selfTest: 'not-run-formal',
        lifecycle: Object.fromEntries(LIFECYCLE_SCENARIOS.map((scenario) => [scenario, false])),
      }),
    ])
  })

  it('fails closed on the first invalid or failed Runtime outcome', async () => {
    let providerId = 700000
    let agentId = 603395
    const rpc = vi.fn(async (_url: string, method: string, params: Record<string, unknown>) => {
      if (method === 'modelProvider/create') return { id: ++providerId }
      if (method === 'agent/create') return { id: ++agentId }
      if (method !== 'agent/selfTest') return { ok: true }
      if (params.agentId === 603397) return { ok: false }
      return {
        ok: true,
        agentComment: 'nonce',
        durationMs: 1,
        taskId: 1015,
        sessionId: 372117,
        ...CLOSED_SELF_TEST_EVIDENCE,
      }
    })

    await expect(
      runManagedRuntimeSelfTests({
        serverUrl: 'http://server',
        computerId: 248727,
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
  let generatedId = 700000
  const rpc = vi.fn(async (_url: string, method: string) =>
    method === 'modelProvider/create' || method === 'agent/create'
      ? { id: ++generatedId }
      : method === 'agent/selfTest'
        ? {
            ok: true,
            agentComment: 'nonce',
            durationMs: 1,
            taskId: 1015,
            sessionId: 372117,
            ...CLOSED_SELF_TEST_EVIDENCE,
            relayDrained: false,
          }
        : { ok: true },
  )
  await expect(
    runManagedRuntimeSelfTests({
      serverUrl: 'http://server',
      computerId: 248727,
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
