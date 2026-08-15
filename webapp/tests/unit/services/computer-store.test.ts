import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 'computer-1',
  displayName: 'Workstation',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

const resource = {
  isolation: 'cgroup' as const,
  fallbackReason: null,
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
    subvolumes: {
      status: 'ok' as const,
      total: 0,
      task: 0,
      nested: 0,
      expiredClosed: 0,
    },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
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
vi.mock('@/lib/sdk', () => ({
  isSdkError: (error: unknown) => error instanceof Error && 'code' in error,
}))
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

  it('loads central Computers without reachability projection', async () => {
    api.list.mockResolvedValue([computer])
    await useComputerStore.getState().fetchComputers()
    expect(useComputerStore.getState().computers).toEqual([computer])
  })

  it('does not turn a missing Server connection into a Computer reachability error', async () => {
    clientAvailable = false

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
      reachability: 'unknown',
      error: '未连接 Server',
      loading: false,
    })
  })

  it('stores a successful resource snapshot as online without a status request', async () => {
    api.resource.mockResolvedValue(resource)

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
      reachability: 'online',
      resource,
      error: null,
      loading: false,
    })
    expect(useComputerStore.getState().healthByComputerId['computer-1']?.fetchedAt).toEqual(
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

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
      errorCode: 'ComputerDeleted',
      error: 'Computer is deleted',
    })
  })

  it('preserves the last successful snapshot when the Computer becomes offline', async () => {
    api.resource
      .mockResolvedValueOnce(resource)
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ComputerOffline' }))
    await useComputerStore.getState().refreshComputerHealth('computer-1')
    const fetchedAt = useComputerStore.getState().healthByComputerId['computer-1']?.fetchedAt

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
      reachability: 'offline',
      resource,
      error: '电脑离线',
      fetchedAt,
      loading: false,
    })
    expect(api.status).not.toHaveBeenCalled()
  })

  it('classifies a resource failure as degraded only after status confirms online', async () => {
    api.resource.mockRejectedValue(new Error('resource failed'))
    api.status.mockResolvedValue({ ok: true, computerId: 'computer-1' })

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(api.status).toHaveBeenCalledWith({ computerId: 'computer-1' })
    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
      reachability: 'online',
      resource: null,
      error: 'resource failed',
      loading: false,
    })
  })

  it('keeps the resource error when the status fallback also fails', async () => {
    api.resource.mockRejectedValue(new Error('resource failed'))
    api.status.mockRejectedValue(new Error('status failed'))

    await useComputerStore.getState().refreshComputerHealth('computer-1')

    expect(useComputerStore.getState().healthByComputerId['computer-1']).toMatchObject({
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

    const first = useComputerStore.getState().refreshComputerHealth('computer-1')
    const second = useComputerStore.getState().refreshComputerHealth('computer-1')
    expect(api.resource).toHaveBeenCalledTimes(1)
    resolveResource?.(resource)
    await Promise.all([first, second])
  })

  it('keeps parallel Computer responses keyed by Computer', async () => {
    const secondResource = { ...resource, activeSessionCount: 2 }
    api.resource.mockImplementation(({ computerId }: { computerId: string }) =>
      Promise.resolve(computerId === 'computer-1' ? resource : secondResource),
    )

    await useComputerStore.getState().refreshComputerHealthList(['computer-1', 'computer-2'])

    expect(useComputerStore.getState().healthByComputerId['computer-1']?.resource).toBe(resource)
    expect(useComputerStore.getState().healthByComputerId['computer-2']?.resource).toBe(
      secondResource,
    )
  })

  it('keeps install command only in transient creation result', async () => {
    api.create.mockResolvedValue({ computerId: 'computer-1', installCommand: 'install now' })
    api.get.mockResolvedValue(computer)
    await expect(useComputerStore.getState().createComputer(' Workstation ')).resolves.toEqual({
      computerId: 'computer-1',
      installCommand: 'install now',
    })
    expect(useComputerStore.getState().creationResult?.installCommand).toBe('install now')
    useComputerStore.getState().clearCreationResult()
    expect(useComputerStore.getState().creationResult).toBeNull()
    expect(api.create).toHaveBeenCalledWith({ displayName: 'Workstation' })
  })

  it('updates only after rename succeeds', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(new Error('failed'))
    await expect(
      useComputerStore.getState().renameComputer('computer-1', 'Renamed'),
    ).rejects.toThrow()
    expect(useComputerStore.getState().computers[0].displayName).toBe('Workstation')
  })

  it('reconciles central facts after an OutcomeUnknown rename without replaying the mutation', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockResolvedValue({ ...computer, displayName: 'Renamed', updatedAt: 3 })
    await expect(
      useComputerStore.getState().renameComputer('computer-1', 'Renamed'),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })
    expect(api.rename).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith({ id: 'computer-1' })
    expect(useComputerStore.getState().computers[0].displayName).toBe('Renamed')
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
        'computer-1': {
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
    api.get.mockResolvedValue({ ...computer, deletedAt: 100 })
    await expect(useComputerStore.getState().deleteComputer('computer-1')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.delete).toHaveBeenCalledTimes(1)
    expect(useComputerStore.getState().computers).toEqual([])
    expect(useComputerStore.getState().healthByComputerId).toEqual({})
  })

  it('removes a Computer only after delete is committed', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.delete.mockResolvedValue({ deleted: true })
    await useComputerStore.getState().deleteComputer('computer-1')
    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('does not restore a health snapshot after the store resets during refresh', async () => {
    let resolveResource: ((value: typeof resource) => void) | undefined
    api.resource.mockReturnValue(
      new Promise<typeof resource>((resolve) => {
        resolveResource = resolve
      }),
    )

    const refresh = useComputerStore.getState().refreshComputerHealth('computer-1')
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

    const refresh = useComputerStore.getState().refreshComputerHealth('computer-1')
    await useComputerStore.getState().deleteComputer('computer-1')
    resolveResource?.(resource)
    await refresh

    expect(useComputerStore.getState().healthByComputerId).toEqual({})
  })
})
