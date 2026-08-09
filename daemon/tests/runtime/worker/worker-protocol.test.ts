import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import {
  WorkerStartConfigSchema,
  WorkerStartupResultSchema,
} from '../../../src/runtime/worker/worker-protocol'

const baseConfig = {
  sessionId: 'session-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  wrappersDir: '/task/session/wrappers',
  workdir: '/work',
  messageStorePath: '/work/messages.sqlite',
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

  it('accepts first-start initialization facts without adding environment data', () => {
    const parsed = WorkerStartConfigSchema.parse({
      ...baseConfig,
      runtimeType: 'claude',
      initialization: {
        cloneRoot: '/work',
        allowInitScript: true,
        dbCommand: 'npm install',
      },
    })
    expect(parsed.initialization).toEqual({
      cloneRoot: '/work',
      allowInitScript: true,
      dbCommand: 'npm install',
    })
  })
})

describe('WorkerStartupResultSchema', () => {
  it('requires explicit startup warnings on a successful start', () => {
    expect(
      WorkerStartupResultSchema.parse({
        status: 'started',
        sessionId: 'session-1',
        runtimeSessionId: 'runtime-1',
        warnings: ['init failed but runtime started'],
      }),
    ).toMatchObject({ warnings: ['init failed but runtime started'] })

    expect(() =>
      WorkerStartupResultSchema.parse({
        status: 'started',
        sessionId: 'session-1',
        runtimeSessionId: 'runtime-1',
      }),
    ).toThrow(/warnings/)
  })
})
