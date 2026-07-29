import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockCreateServer, mockCreateClient, mockBuildProvider } = vi.hoisted(() => ({
  mockCreateServer: vi.fn(),
  mockCreateClient: vi.fn(),
  mockBuildProvider: vi.fn(),
}))

vi.mock('../../../src/services/opencode-server.js', () => ({
  buildOpencodeProviderFromEnv: (...args: unknown[]) => mockBuildProvider(...args),
  createPerSessionServer: (...args: unknown[]) => mockCreateServer(...args),
}))
vi.mock('@opencode-ai/sdk', () => ({
  createOpencodeClient: (...args: unknown[]) => mockCreateClient(...args),
}))
vi.mock('../../../src/services/model-utils.js', () => ({
  resolveProviderModelInfo: vi.fn(() => ({ modelID: 'model-a' })),
}))

import { canResumeMimoSession, createMimoSession } from '../../../src/runtime/opencode/shared'

describe('MiMo V1 local shared helper', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBuildProvider.mockReturnValue({ providerId: 'provider-a', modelID: 'model-a' })
    mockCreateServer.mockResolvedValue({ url: 'http://127.0.0.1:9999', close: vi.fn() })
    mockCreateClient.mockReturnValue({
      session: { create: vi.fn().mockResolvedValue({ data: { id: 'mimo-1' } }) },
    })
  })

  it('keeps MiMo resume as the existing local non-empty ID check', async () => {
    await expect(canResumeMimoSession('mimo-1')).resolves.toBe(true)
    await expect(canResumeMimoSession('')).resolves.toBe(false)
  })

  it('starts only the MiMo V1 bridge server', async () => {
    const session = await createMimoSession({
      sessionId: 's1',
      workdir: '/work',
      agentId: 'a1',
      taskId: 't1',
      isResume: false,
      providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
      input: (async function* () {})(),
    })
    expect(mockCreateServer).toHaveBeenCalledWith('mimo', expect.any(Array), expect.any(Object))
    expect(session.runtimeSessionId).toBe('mimo-1')
  })
})
