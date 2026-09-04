import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const workerMocks = vi.hoisted(() => ({
  events: [] as string[],
  onBarrier: undefined as (() => void | Promise<void>) | undefined,
  supervisorOptions: undefined as
    | { onMessageCommitted(committedThrough: number): void }
    | undefined,
  register: vi.fn((_sessionId: number, _supervisor: unknown, _instanceId: string) => {
    workerMocks.events.push('register')
  }),
  unregister: vi.fn((_sessionId: number, _instanceId: string) => {
    workerMocks.events.push('unregister')
  }),
}))

vi.mock('../../../src/services/real-bin.js', () => ({
  renderGuardWrappers: vi.fn(),
}))

vi.mock('../../../src/runtime/worker/runtime-worker-registry.js', () => ({
  runtimeWorkerRegistry: {
    register: workerMocks.register,
    unregister: workerMocks.unregister,
  },
}))

vi.mock('../../../src/runtime/worker/runtime-worker-supervisor.js', () => ({
  RuntimeWorkerFaultInjectionUnavailableError: class extends Error {},
  RuntimeWorkerSupervisor: class {
    readonly controlSignal = new AbortController().signal

    constructor(options: {
      onMessageCommitted(committedThrough: number): void
    }) {
      workerMocks.supervisorOptions = options
    }

    async start(): Promise<unknown> {
      return {
        port: 4321,
        result: {
          status: 'started',
          sessionId: 586789,
          runtimeSessionId: 'runtime-goose',
          warnings: [],
        },
      }
    }

    async activate(): Promise<void> {}

    async shutdown<T>(close: () => Promise<T>): Promise<T> {
      workerMocks.events.push('shutdown:start')
      const result = await close()
      workerMocks.events.push('close:complete')
      await workerMocks.onBarrier?.()
      workerMocks.events.push('shutdown:complete')
      return result
    }

    getCleanupOutcome(): undefined {
      return undefined
    }
  },
}))

import {
  createRuntimeWorkerSession,
  setRuntimeWorkerDaemonBaseUrl,
} from '../../../src/runtime/worker/runtime-worker-factory'

function createWorker(projectWorkerMessages: ReturnType<typeof vi.fn>) {
  return createRuntimeWorkerSession({
    registry: {
      failWorkerSession: vi.fn(),
      projectWorkerMessages,
    } as never,
    scope: {
      sessionId: 586789,
      attachPid: vi.fn(),
      waitUntilEmpty: vi.fn(),
      kill: vi.fn(),
      close: vi.fn(),
    },
    serverUrl: 'https://server.example.test',
    sessionId: 586789,
    taskId: 1019,
    agentId: 529838,
    workdir: process.cwd(),
    context: undefined,
    providerEnv: {},
    runtimeSessionId: undefined,
    runtimeType: 'goose',
  })
}

describe('Runtime Worker factory close barriers', () => {
  beforeEach(() => {
    workerMocks.events.length = 0
    workerMocks.onBarrier = undefined
    workerMocks.supervisorOptions = undefined
    vi.clearAllMocks()
    setRuntimeWorkerDaemonBaseUrl('http://127.0.0.1:3000')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('projects the close result before normal close releases Worker ownership', async () => {
    const projectWorkerMessages = vi.fn(() => workerMocks.events.push('project:17'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        workerMocks.events.push('close:request')
        return new Response(JSON.stringify({ committedThrough: 17 }))
      }),
    )
    const worker = await createWorker(projectWorkerMessages)

    await worker.handle.close()

    expect(projectWorkerMessages).toHaveBeenCalledWith(586789, 17)
    expect(workerMocks.events).toEqual([
      'register',
      'shutdown:start',
      'close:request',
      'project:17',
      'close:complete',
      'shutdown:complete',
      'unregister',
    ])
    expect(workerMocks.unregister).toHaveBeenCalledWith(586789, expect.any(String))
  })

  it('projects the close result during setup rollback after the projector was published', async () => {
    const projectWorkerMessages = vi.fn(() => workerMocks.events.push('project:19'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        workerMocks.events.push('close:request')
        return new Response(JSON.stringify({ committedThrough: 19 }))
      }),
    )
    const worker = await createWorker(projectWorkerMessages)

    await worker.abort(true)

    expect(projectWorkerMessages).toHaveBeenCalledTimes(1)
    expect(projectWorkerMessages).toHaveBeenCalledWith(586789, 19)
    expect(workerMocks.events).toEqual([
      'register',
      'shutdown:start',
      'close:request',
      'project:19',
      'close:complete',
      'shutdown:complete',
      'unregister',
    ])
    expect(workerMocks.unregister).toHaveBeenCalledWith(586789, expect.any(String))
  })

  it('does not project the close result during setup rollback before publication', async () => {
    const projectWorkerMessages = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        workerMocks.events.push('close:request')
        return new Response(JSON.stringify({ committedThrough: 23 }))
      }),
    )
    const worker = await createWorker(projectWorkerMessages)

    await worker.abort(false)

    expect(projectWorkerMessages).not.toHaveBeenCalled()
    expect(workerMocks.events).toEqual([
      'register',
      'shutdown:start',
      'close:request',
      'close:complete',
      'shutdown:complete',
      'unregister',
    ])
  })
})
