import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 31,
  name: 'Workstation',
  reachability: 'online' as const,
  lastSeenAt: 10,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

const resource = {
  isolation: 'cgroup' as const,
  fallbackReason: null,
  systemMemory: { totalBytes: 1000, availableBytes: 380, usedPercent: 62 },
  guard: {
    psi: { memory: 'ok' as const, io: 'ok' as const },
    limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
  },
  disk: {
    status: 'ok' as const,
    path: '/',
    totalBytes: 1000,
    availableBytes: 600,
    usedBytes: 400,
    warningPercent: 80,
    blockPercent: 95,
    usedPercent: 40,
  },
  btrfs: {
    health: { status: 'not_btrfs' as const, path: '/' },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

const status = {
  ok: true as const,
  computerId: 31,
  online: true,
  buildId: '20260816051456-aaaaaaaaaaaa',
  installedBuildId: '20260816051456-aaaaaaaaaaaa',
  latestBuildId: '20260816051457-bbbbbbbbbbbb',
  versions: ['20260816051457-bbbbbbbbbbbb', '20260816051456-aaaaaaaaaaaa'],
  upToDate: false,
  platform: 'linux',
  arch: 'x64',
  syncStatus: null,
  lastError: null,
  lastSyncAt: null,
}

let clientAvailable = true
const api = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
  resource: vi.fn(),
  status: vi.fn(),
}
vi.mock('@/lib/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sdk')>()
  return {
    ...actual,
    isSdkError: (error: unknown) => error instanceof Error && 'code' in error,
  }
})
vi.mock('@/services/agent-client', () => ({
  getClient: () => (clientAvailable ? { computer: api } : null),
}))

import { useComputerStore } from '@/services/computer-store'

describe('Computer store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clientAvailable = true
    useComputerStore.getState().reset()
  })

  it('loads central Computers with canonical reachability', async () => {
    api.list.mockResolvedValue([computer])
    await useComputerStore.getState().fetchComputers()
    expect(useComputerStore.getState().computers).toEqual([computer])
  })

  it('does not commit a list response after its App data generation expires', async () => {
    let finishList: () => void = () => undefined
    api.list.mockReturnValueOnce(
      new Promise<(typeof computer)[]>((resolve) => {
        finishList = () => resolve([computer])
      }),
    )
    let current = true

    const request = useComputerStore.getState().fetchComputers({ shouldCommit: () => current })
    current = false
    finishList()
    await request

    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('refreshes only one Computer from a global update hint', async () => {
    const other = { ...computer, id: 32, name: 'Other' }
    useComputerStore.setState({ computers: [computer, other] })
    api.get.mockResolvedValue({
      ...computer,
      name: 'Renamed elsewhere',
      reachability: 'offline',
      lastSeenAt: 20,
    })

    await useComputerStore.getState().refreshComputer(31)

    expect(api.get).toHaveBeenCalledWith({ id: 31 })
    expect(useComputerStore.getState().computers).toEqual([
      { ...computer, name: 'Renamed elsewhere', reachability: 'offline', lastSeenAt: 20 },
      other,
    ])
  })

  it('adds a newly observed Computer and removes a deleted one', async () => {
    api.get.mockResolvedValueOnce(computer)
    await useComputerStore.getState().refreshComputer(31)
    expect(useComputerStore.getState().computers).toEqual([computer])

    // 软删=删除：get 对已删电脑返回 404，而不是带 deletedAt 的实体。
    api.get.mockRejectedValueOnce(
      Object.assign(new Error('not found'), { code: 'ComputerNotFound' }),
    )
    await useComputerStore.getState().refreshComputer(31)
    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('treats a resource PermissionDenied as expected without a user-visible error', async () => {
    api.resource.mockRejectedValue(
      Object.assign(new Error('forbidden'), { code: 'PermissionDenied' }),
    )
    api.status.mockResolvedValue({ ok: true, computerId: 31, online: false })
    await useComputerStore.getState().refreshComputerHealth(31)
    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      errorCode: 'PermissionDenied',
      error: null,
    })
  })

  it('does not turn a missing Server connection into a Computer reachability error', async () => {
    clientAvailable = false

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'unknown',
      error: '未连接服务器',
      loading: false,
    })
  })

  it('stores a successful resource snapshot as online without a status request', async () => {
    api.resource.mockResolvedValue(resource)

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'online',
      resource,
      error: null,
      loading: false,
    })
    expect(useComputerStore.getState().healthByComputerId[31]?.fetchedAt).toEqual(
      expect.any(Number),
    )
    expect(api.status).not.toHaveBeenCalled()
  })

  it('preserves the canonical error code for Session resource projection', async () => {
    api.resource.mockRejectedValue(
      Object.assign(new Error('Computer is deleted'), { code: 'ComputerDeleted' }),
    )
    api.status.mockRejectedValue(
      Object.assign(new Error('Computer is deleted'), { code: 'ComputerDeleted' }),
    )

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      errorCode: 'ComputerDeleted',
      error: 'Computer is deleted（错误码：ComputerDeleted）',
    })
  })

  it('preserves the last successful snapshot when the Computer becomes offline', async () => {
    api.resource
      .mockResolvedValueOnce(resource)
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ComputerOffline' }))
    await useComputerStore.getState().refreshComputerHealth(31)
    const fetchedAt = useComputerStore.getState().healthByComputerId[31]?.fetchedAt

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'offline',
      resource,
      error: '电脑离线',
      fetchedAt,
      loading: false,
    })
    expect(api.status).not.toHaveBeenCalled()
  })

  it('does not log the expected offline health error at error level', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    api.resource.mockRejectedValue(
      Object.assign(new Error('Daemon is unreachable'), { code: 'ComputerOffline' }),
    )

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(errorSpy).not.toHaveBeenCalled()
    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'offline',
      error: '电脑离线',
    })
    errorSpy.mockRestore()
  })

  it('does not ask a Computer already known offline and keeps its last snapshot', async () => {
    api.resource.mockResolvedValueOnce(resource)
    useComputerStore.setState({ computers: [computer] })
    await useComputerStore.getState().refreshComputerHealth(31)
    const fetchedAt = useComputerStore.getState().healthByComputerId[31]?.fetchedAt

    api.resource.mockClear()
    useComputerStore.setState({ computers: [{ ...computer, reachability: 'offline' }] })
    await useComputerStore.getState().refreshComputerHealth(31)

    // 已知离线：不再请求 daemon（每次请求都只会得到 503），可达性由 WS 事件维护
    expect(api.resource).not.toHaveBeenCalled()
    expect(api.status).not.toHaveBeenCalled()
    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'offline',
      resource,
      errorCode: 'ComputerOffline',
      error: '电脑离线',
      fetchedAt,
      loading: false,
    })
  })

  it('does not ask a never-installed Computer and reports it as unknown', async () => {
    useComputerStore.setState({
      computers: [{ ...computer, reachability: 'unknown', lastSeenAt: null }],
    })

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(api.resource).not.toHaveBeenCalled()
    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'unknown',
      errorCode: null,
      error: null,
      loading: false,
    })
  })

  it('classifies a resource failure as degraded only after status confirms online', async () => {
    api.resource.mockRejectedValue(new Error('resource failed'))
    api.status.mockResolvedValue({ ok: true, computerId: 31 })

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(api.status).toHaveBeenCalledWith({ id: 31 })
    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'online',
      resource: null,
      error: 'resource failed',
      loading: false,
    })
  })

  it('keeps the resource error when the status fallback also fails', async () => {
    api.resource.mockRejectedValue(new Error('resource failed'))
    api.status.mockRejectedValue(new Error('status failed'))

    await useComputerStore.getState().refreshComputerHealth(31)

    expect(useComputerStore.getState().healthByComputerId[31]).toMatchObject({
      reachability: 'error',
      error: 'resource failed',
      loading: false,
    })
  })

  it('deduplicates concurrent health refreshes for the same Computer', async () => {
    let resolveResource: ((value: typeof resource) => void) | undefined
    api.resource.mockReturnValue(
      new Promise<typeof resource>((resolve) => {
        resolveResource = resolve
      }),
    )

    const first = useComputerStore.getState().refreshComputerHealth(31)
    const second = useComputerStore.getState().refreshComputerHealth(31)
    expect(api.resource).toHaveBeenCalledTimes(1)
    resolveResource?.(resource)
    await Promise.all([first, second])
  })

  it('keeps parallel Computer responses keyed by Computer', async () => {
    const secondResource = { ...resource, activeSessionCount: 2 }
    api.resource.mockImplementation(({ id }: { id: string }) =>
      Promise.resolve(id === 31 ? resource : secondResource),
    )

    await useComputerStore.getState().refreshComputerHealthList([31, 'computer-2'])

    expect(useComputerStore.getState().healthByComputerId[31]?.resource).toBe(resource)
    expect(useComputerStore.getState().healthByComputerId['computer-2']?.resource).toBe(
      secondResource,
    )
  })

  it('adds the created Computer to the list and returns it without a creation result', async () => {
    api.create.mockResolvedValue({ computerId: 31 })
    api.get.mockResolvedValue(computer)
    await expect(useComputerStore.getState().createComputer(' Workstation ')).resolves.toBe(
      computer,
    )
    expect(useComputerStore.getState().computers).toEqual([computer])
    expect(api.create).toHaveBeenCalledWith({ name: 'Workstation' })
    expect(useComputerStore.getState()).not.toHaveProperty('creationResult')
  })

  it('updates only after rename succeeds', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(new Error('failed'))
    await expect(useComputerStore.getState().renameComputer(31, 'Renamed')).rejects.toThrow()
    expect(useComputerStore.getState().computers[0].name).toBe('Workstation')
  })

  it('reconciles central facts after an OutcomeUnknown rename without replaying the mutation', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockResolvedValue({ ...computer, name: 'Renamed', updatedAt: 3 })
    await expect(useComputerStore.getState().renameComputer(31, 'Renamed')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.rename).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith({ id: 31 })
    expect(useComputerStore.getState().computers[0].name).toBe('Renamed')
  })

  it('removes the Computer when an unknown rename reconciliation reads 404', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ComputerNotFound' }))
    await expect(useComputerStore.getState().renameComputer(31, 'Renamed')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('reconciles the list after an OutcomeUnknown create without replaying it', async () => {
    api.create.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.list.mockResolvedValue([computer])
    await expect(useComputerStore.getState().createComputer('Workstation')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.create).toHaveBeenCalledTimes(1)
    expect(api.list).toHaveBeenCalledTimes(1)
    expect(useComputerStore.getState().computers).toEqual([computer])
  })

  it('reconciles a committed deletion after OutcomeUnknown', async () => {
    useComputerStore.setState({
      computers: [computer],
      healthByComputerId: {
        31: {
          reachability: 'online',
          resource,
          health: { level: 'ok', text: '运行正常' },
          error: null,
          fetchedAt: 1,
          loading: false,
        },
      },
    })
    api.delete.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockRejectedValue(Object.assign(new Error('not found'), { code: 'ComputerNotFound' }))
    await expect(useComputerStore.getState().deleteComputer(31)).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.delete).toHaveBeenCalledTimes(1)
    expect(useComputerStore.getState().computers).toEqual([])
    expect(useComputerStore.getState().healthByComputerId).toEqual({})
  })

  it('removes a Computer only after delete is committed', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.delete.mockResolvedValue({ deleted: true })
    await useComputerStore.getState().deleteComputer(31)
    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('does not restore a health snapshot after the store resets during refresh', async () => {
    let resolveResource: ((value: typeof resource) => void) | undefined
    api.resource.mockReturnValue(
      new Promise<typeof resource>((resolve) => {
        resolveResource = resolve
      }),
    )

    const refresh = useComputerStore.getState().refreshComputerHealth(31)
    useComputerStore.getState().reset()
    resolveResource?.(resource)
    await refresh

    expect(useComputerStore.getState().healthByComputerId).toEqual({})
  })

  it('does not restore health after a Computer is deleted during refresh', async () => {
    let resolveResource: ((value: typeof resource) => void) | undefined
    api.resource.mockReturnValue(
      new Promise<typeof resource>((resolve) => {
        resolveResource = resolve
      }),
    )
    api.delete.mockResolvedValue({ deleted: true })
    useComputerStore.setState({ computers: [computer] })

    const refresh = useComputerStore.getState().refreshComputerHealth(31)
    await useComputerStore.getState().deleteComputer(31)
    resolveResource?.(resource)
    await refresh

    expect(useComputerStore.getState().healthByComputerId).toEqual({})
  })

  it('writes the authoritative status into the shared slice and returns it', async () => {
    api.status.mockResolvedValue(status)

    const result = await useComputerStore.getState().refreshComputerStatus(31)

    expect(result).toEqual(status)
    expect(useComputerStore.getState().statusByComputerId[31]).toEqual({
      status,
      loading: false,
      error: null,
    })
  })

  it('records a status failure as unavailable without keeping a stale status', async () => {
    api.status.mockRejectedValueOnce(new Error('status failed'))

    await useComputerStore.getState().refreshComputerStatus(31)

    expect(useComputerStore.getState().statusByComputerId[31]).toEqual({
      status: null,
      loading: false,
      error: 'status failed',
    })
  })

  it('does not log the expected offline status error at error level', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    api.status.mockRejectedValue(
      Object.assign(new Error('Daemon is unreachable'), { code: 'ComputerOffline' }),
    )

    await useComputerStore.getState().refreshComputerStatus(31)

    expect(errorSpy).not.toHaveBeenCalled()
    expect(useComputerStore.getState().statusByComputerId[31]).toMatchObject({
      status: null,
      error: '电脑离线',
    })
    errorSpy.mockRestore()
  })

  it('keeps the previous status visible while a background refresh is in flight', async () => {
    api.status.mockResolvedValueOnce(status)
    await useComputerStore.getState().refreshComputerStatus(31)

    let resolveStatus: ((value: typeof status) => void) | undefined
    api.status.mockReturnValueOnce(
      new Promise<typeof status>((resolve) => {
        resolveStatus = resolve
      }),
    )
    const refresh = useComputerStore.getState().refreshComputerStatus(31)

    expect(useComputerStore.getState().statusByComputerId[31]).toMatchObject({
      status,
      loading: false,
    })
    resolveStatus?.({ ...status, installedBuildId: status.latestBuildId, upToDate: true })
    await refresh
    expect(useComputerStore.getState().statusByComputerId[31]?.status?.installedBuildId).toBe(
      status.latestBuildId,
    )
  })

  it('deduplicates concurrent status refreshes for the same Computer', async () => {
    let resolveStatus: ((value: typeof status) => void) | undefined
    api.status.mockReturnValue(
      new Promise<typeof status>((resolve) => {
        resolveStatus = resolve
      }),
    )

    const first = useComputerStore.getState().refreshComputerStatus(31)
    const second = useComputerStore.getState().refreshComputerStatus(31)
    expect(api.status).toHaveBeenCalledTimes(1)
    resolveStatus?.(status)
    await Promise.all([first, second])
  })

  it('does not restore a status snapshot after the store resets during refresh', async () => {
    let resolveStatus: ((value: typeof status) => void) | undefined
    api.status.mockReturnValue(
      new Promise<typeof status>((resolve) => {
        resolveStatus = resolve
      }),
    )

    const refresh = useComputerStore.getState().refreshComputerStatus(31)
    useComputerStore.getState().reset()
    resolveStatus?.(status)
    await refresh

    expect(useComputerStore.getState().statusByComputerId).toEqual({})
  })

  it('applies an upgrade-polled status to the single shared slice', () => {
    useComputerStore.getState().applyComputerStatus(31, status)

    expect(useComputerStore.getState().statusByComputerId[31]).toEqual({
      status,
      loading: false,
      error: null,
    })
  })

  it('drops the status snapshot when delete is committed', async () => {
    useComputerStore.setState({
      computers: [computer],
      statusByComputerId: { 31: { status, loading: false, error: null } },
    })
    api.delete.mockResolvedValue({ deleted: true })

    await useComputerStore.getState().deleteComputer(31)

    expect(useComputerStore.getState().statusByComputerId).toEqual({})
  })

  it('does not restore status after a Computer is deleted during refresh', async () => {
    let resolveStatus: ((value: typeof status) => void) | undefined
    api.status.mockReturnValue(
      new Promise<typeof status>((resolve) => {
        resolveStatus = resolve
      }),
    )
    api.delete.mockResolvedValue({ deleted: true })
    useComputerStore.setState({ computers: [computer] })

    const refresh = useComputerStore.getState().refreshComputerStatus(31)
    await useComputerStore.getState().deleteComputer(31)
    resolveStatus?.(status)
    await refresh

    expect(useComputerStore.getState().statusByComputerId).toEqual({})
  })
})
