import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkerStartConfig } from '../../../src/runtime/worker/worker-protocol'

const { mockPi, mockKimi, mockOpenCode } = vi.hoisted(() => ({
  mockPi: vi.fn(),
  mockKimi: vi.fn(),
  mockOpenCode: vi.fn(),
}))

vi.mock('../../../src/runtime/pi/worker-adapter.js', () => ({
  createPiWorkerSession: (...args: unknown[]) => mockPi(...args),
}))
vi.mock('../../../src/runtime/kimicode/worker-adapter.js', () => ({
  createKimiWorkerSession: (...args: unknown[]) => mockKimi(...args),
}))
vi.mock('../../../src/runtime/opencode/worker-adapter.js', () => ({
  createOpenCodeWorkerSession: (...args: unknown[]) => mockOpenCode(...args),
}))

import { loadWorkerSession } from '../../../src/runtime/worker/worker-entry-adapter'

const config: WorkerStartConfig = {
  runtimeType: 'opencode',
  sessionId: 's1',
  taskId: 't1',
  agentId: 'a1',
  workdir: '/work',
  messageStorePath: '/messages.sqlite',
  runtimeEnv: {},
  providerEnv: { OPENCODE_PROVIDER_ID: 'provider-a' },
}

describe('loadWorkerSession', () => {
  beforeEach(() => vi.clearAllMocks())

  it('routes OpenCode exclusively to the V2 Worker adapter', async () => {
    const session = { runtimeSessionId: 'ses-opencode' }
    mockOpenCode.mockResolvedValue(session)

    await expect(loadWorkerSession(config)).resolves.toBe(session)
    expect(mockOpenCode).toHaveBeenCalledWith(config)
    expect(mockPi).not.toHaveBeenCalled()
    expect(mockKimi).not.toHaveBeenCalled()
  })
})
