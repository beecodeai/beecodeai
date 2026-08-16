import { describe, expect, it } from 'vitest'
import { WorkerStartConfigSchema } from '../src/runtime/worker/worker-protocol'

describe('Runtime self-test Worker boundary', () => {
  it('rejects Server URL and self-test control fields from Worker start config', () => {
    const base = {
      runtimeType: 'claude',
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      wrappersDir: '/tmp/wrappers',
      workdir: '/tmp/workdir',
      messageStorePath: '/tmp/messages.sqlite',
    }
    expect(
      WorkerStartConfigSchema.safeParse({ ...base, serverUrl: 'https://server.example' }).success,
    ).toBe(false)
    expect(WorkerStartConfigSchema.safeParse({ ...base, providerSelfTest: true }).success).toBe(
      false,
    )
  })
})
