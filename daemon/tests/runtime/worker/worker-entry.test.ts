import { describe, expect, it, vi } from 'vitest'

const { createWorkerServer } = vi.hoisted(() => ({
  createWorkerServer: vi.fn(() => ({ start: vi.fn(), closed: Promise.resolve() })),
}))

vi.mock('../../../src/runtime/worker/worker-server.js', () => ({ createWorkerServer }))

import { runWorkerEntry } from '../../../src/runtime/worker/worker-entry'

describe('worker entry lifecycle', () => {
  it('does not install a Runtime-specific close policy', async () => {
    await runWorkerEntry([
      '--session-id',
      '335153',
      '--daemon-url',
      'http://127.0.0.1:9628',
      '--worker-instance-id',
      'worker-1',
    ])

    const options = createWorkerServer.mock.calls[0]?.[0] as Record<string, unknown>
    expect(options).not.toHaveProperty('onClosed')
  })
})
