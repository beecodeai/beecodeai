import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk'
import { useSessionStatusStore } from '@/services/session-status-store'

const { status, getClient } = vi.hoisted(() => ({
  status: vi.fn(),
  getClient: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({ getClient }))

const active = (sessionId: string, workdir: string) => ({
  sessionId,
  runtimePresent: true as const,
  lastStatus: 'idle' as const,
  workdir,
})

describe('session status store', () => {
  beforeEach(() => {
    status.mockReset()
    getClient.mockReset()
    getClient.mockReturnValue({ session: { status } })
    useSessionStatusStore.getState().reset()
  })

  it('stores status independently by exact sessionId', async () => {
    status.mockImplementation(async ({ sessionId }: { sessionId: string }) =>
      active(sessionId, `/work/${sessionId}`),
    )

    await Promise.all([
      useSessionStatusStore.getState().refreshSessionStatus('session-a'),
      useSessionStatusStore.getState().refreshSessionStatus('session-b'),
    ])

    const state = useSessionStatusStore.getState().statusBySessionId
    expect(state['session-a']?.value).toEqual(active('session-a', '/work/session-a'))
    expect(state['session-b']?.value).toEqual(active('session-b', '/work/session-b'))
  })

  it('deduplicates concurrent requests for one Session', async () => {
    let resolve!: (value: ReturnType<typeof active>) => void
    status.mockReturnValue(
      new Promise<ReturnType<typeof active>>((done) => {
        resolve = done
      }),
    )

    const first = useSessionStatusStore.getState().refreshSessionStatus('session-a')
    const second = useSessionStatusStore.getState().refreshSessionStatus('session-a')
    expect(status).toHaveBeenCalledTimes(1)
    resolve(active('session-a', '/work/a'))
    await Promise.all([first, second])
  })

  it('clears a previous workdir while refreshing and preserves the error code', async () => {
    status.mockResolvedValueOnce(active('session-a', '/work/old'))
    await useSessionStatusStore.getState().refreshSessionStatus('session-a')

    let reject!: (reason: unknown) => void
    status.mockReturnValueOnce(
      new Promise((_resolve, fail) => {
        reject = fail
      }),
    )
    const refresh = useSessionStatusStore.getState().refreshSessionStatus('session-a')
    expect(useSessionStatusStore.getState().statusBySessionId['session-a']).toMatchObject({
      loading: true,
      value: null,
    })

    reject(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    await refresh
    expect(useSessionStatusStore.getState().statusBySessionId['session-a']).toMatchObject({
      loading: false,
      value: null,
      errorCode: 'ComputerOffline',
      error: 'Computer is offline（错误码：ComputerOffline）',
    })
  })

  it('does not let an old Server response repopulate the same Session key', async () => {
    let resolveOld!: (value: ReturnType<typeof active>) => void
    status.mockReturnValueOnce(
      new Promise<ReturnType<typeof active>>((resolve) => {
        resolveOld = resolve
      }),
    )
    const oldRequest = useSessionStatusStore.getState().refreshSessionStatus('session-a')

    const nextStatus = vi.fn().mockResolvedValue(active('session-a', '/work/new'))
    getClient.mockReturnValue({ session: { status: nextStatus } })
    await useSessionStatusStore.getState().refreshSessionStatus('session-a')
    resolveOld(active('session-a', '/work/old'))
    await oldRequest

    expect(useSessionStatusStore.getState().statusBySessionId['session-a']?.value).toEqual(
      active('session-a', '/work/new'),
    )
  })
})
