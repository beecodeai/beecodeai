import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import {
  WorkerStartConfigSchema,
  WorkerStartupResultSchema,
} from '../../../src/runtime/worker/worker-protocol'

const baseConfig = {
  sessionId: 434159,
  workerInstanceId: 'test-worker-instance',
  taskId: 1017,
  agentId: 282554,
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:9689',
  cliBinDir: '/version',
  wrappersDir: '/task/session/wrappers',
  workdir: '/work',
  messageStorePath: '/work/messages.sqlite',
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}

describe('WorkerStartConfigSchema runtimeType', () => {
  it.each(MANAGED_RUNTIME_TYPES)('accepts managed runtime %s', (runtimeType) => {
    expect(WorkerStartConfigSchema.parse({ ...baseConfig, runtimeType }).runtimeType).toBe(
      runtimeType,
    )
  })

  it.each(['workerInstanceId', 'serverUrl', 'daemonUrl', 'cliBinDir', 'computerToken'])(
    'requires session context field %s',
    (field) => {
      const invalid = { ...baseConfig, runtimeType: 'claude' } as Record<string, unknown>
      delete invalid[field]
      expect(WorkerStartConfigSchema.safeParse(invalid).success).toBe(false)
    },
  )

  it('rejects non-HTTP control-plane URLs', () => {
    expect(
      WorkerStartConfigSchema.safeParse({
        ...baseConfig,
        runtimeType: 'claude',
        daemonUrl: 'file:///tmp/daemon.sock',
      }).success,
    ).toBe(false)
  })
  it.each(['https://server.example.test/path?token=1', 'http://127.0.0.1:9689/#fragment'])(
    'rejects control-plane URLs with query or fragment: %s',
    (serverUrl) => {
      expect(
        WorkerStartConfigSchema.safeParse({ ...baseConfig, runtimeType: 'claude', serverUrl })
          .success,
      ).toBe(false)
    },
  )

  it('rejects a missing runtime instead of defaulting to Pi', () => {
    expect(() => WorkerStartConfigSchema.parse(baseConfig)).toThrow(/runtimeType/)
  })

  it('rejects an unknown runtime and reports its value', () => {
    expect(() =>
      WorkerStartConfigSchema.parse({ ...baseConfig, runtimeType: 'future-runtime' }),
    ).toThrow(/runtimeType/)
  })

  it('accepts the Pi codemode launch switch', () => {
    expect(
      WorkerStartConfigSchema.parse({ ...baseConfig, runtimeType: 'pi', piCodemode: true })
        .piCodemode,
    ).toBe(true)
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

  it('accepts only an absolute runtime executable path', () => {
    expect(
      WorkerStartConfigSchema.parse({
        ...baseConfig,
        runtimeType: 'codebuddy',
        runtimeExecutable: '/managed/bin/codebuddy',
      }).runtimeExecutable,
    ).toBe('/managed/bin/codebuddy')
    expect(
      WorkerStartConfigSchema.safeParse({
        ...baseConfig,
        runtimeType: 'codebuddy',
        runtimeExecutable: 'bin/codebuddy',
      }).success,
    ).toBe(false)
  })
})

describe('WorkerStartupResultSchema', () => {
  it('requires explicit startup warnings on a successful start', () => {
    expect(
      WorkerStartupResultSchema.parse({
        status: 'started',
        sessionId: 434159,
        workerInstanceId: 'test-worker-instance',
        runtimeSessionId: 'runtime-1',
        warnings: ['init failed but runtime started'],
      }),
    ).toMatchObject({ warnings: ['init failed but runtime started'] })

    expect(() =>
      WorkerStartupResultSchema.parse({
        status: 'started',
        sessionId: 434159,
        workerInstanceId: 'test-worker-instance',
        runtimeSessionId: 'runtime-1',
      }),
    ).toThrow(/warnings/)
  })
})
