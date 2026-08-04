import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import { WorkerStartConfigSchema } from '../../../src/runtime/worker/worker-protocol'

const baseConfig = {
  sessionId: 'session-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  workdir: '/work',
  messageStorePath: '/work/messages.sqlite',
  runtimeEnv: {},
}

describe('WorkerStartConfigSchema runtimeType', () => {
  it.each(MANAGED_RUNTIME_TYPES)('accepts managed runtime %s', (runtimeType) => {
    expect(WorkerStartConfigSchema.parse({ ...baseConfig, runtimeType }).runtimeType).toBe(
      runtimeType,
    )
  })

  it('rejects a missing runtime instead of defaulting to Pi', () => {
    expect(() => WorkerStartConfigSchema.parse(baseConfig)).toThrow(/runtimeType/)
  })

  it('rejects an unknown runtime and reports its value', () => {
    expect(() =>
      WorkerStartConfigSchema.parse({ ...baseConfig, runtimeType: 'future-runtime' }),
    ).toThrow(/runtimeType/)
  })
})
