import { describe, expect, it } from 'vitest'
import { WorkerStartConfigSchema } from '../src/runtime/worker/worker-protocol'

describe('Runtime self-test Worker boundary', () => {
  it('accepts canonical routing fields while rejecting self-test controls', () => {
    const base = {
      runtimeType: 'claude',
      sessionId: 335153,
      workerInstanceId: 'test-worker-instance',
      taskId: 1013,
      agentId: 603396,
      serverUrl: 'https://server.example',
      daemonUrl: 'http://127.0.0.1:9689',
      cliBinDir: '/version',
      wrappersDir: '/tmp/wrappers',
      workdir: '/tmp/workdir',
      messageStorePath: '/tmp/messages.sqlite',
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    }
    expect(WorkerStartConfigSchema.safeParse(base).success).toBe(true)
    expect(WorkerStartConfigSchema.safeParse({ ...base, providerSelfTest: true }).success).toBe(
      false,
    )
  })
})
