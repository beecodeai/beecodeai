import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

const { runtimeInfo, getClient } = vi.hoisted(() => ({
  runtimeInfo: vi.fn(),
  getClient: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({ getClient }))

const alphaRuntime = {
  type: 'shared',
  name: 'Alpha Runtime',
  version: '1.0.0',
  registered: true,
  supportsBuiltinModels: true,
}
const betaRuntime = {
  ...alphaRuntime,
  name: 'Beta Runtime',
  supportsBuiltinModels: false,
}

describe('runtime info store', () => {
  beforeEach(() => {
    runtimeInfo.mockReset()
    getClient.mockReset()
    getClient.mockReturnValue({ computer: { runtimeInfo } })
    useRuntimeInfoStore.getState().reset()
  })

  it('isolates metadata for Computers that expose the same runtime type', async () => {
    runtimeInfo.mockImplementation(async ({ computerId }: { computerId: string }) => ({
      items: computerId === 'alpha' ? [alphaRuntime] : [betaRuntime],
    }))

    await Promise.all([
      useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha'),
      useRuntimeInfoStore.getState().fetchRuntimeInfos('beta'),
    ])

    const state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.alpha).toEqual([alphaRuntime])
    expect(state.itemsByComputerId.beta).toEqual([betaRuntime])
  })

  it('deduplicates concurrent requests for one Computer', async () => {
    let resolveRequest!: (value: { items: (typeof alphaRuntime)[] }) => void
    runtimeInfo.mockReturnValue(
      new Promise<{ items: (typeof alphaRuntime)[] }>((resolve) => {
        resolveRequest = resolve
      }),
    )

    const first = useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')
    const second = useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')
    expect(runtimeInfo).toHaveBeenCalledTimes(1)
    resolveRequest({ items: [alphaRuntime] })
    await Promise.all([first, second])
  })

  it('maps the offline SDK error to a plain-language message', async () => {
    runtimeInfo.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))

    await useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')

    expect(useRuntimeInfoStore.getState().errorByComputerId.alpha).toBe(
      '电脑离线，暂时无法查看编程工具',
    )
  })

  it('keeps one Computer usable when another fails and retries only the failed Computer', async () => {
    runtimeInfo.mockImplementation(async ({ computerId }: { computerId: string }) => {
      if (computerId === 'beta') throw new Error('Computer offline')
      return { items: [alphaRuntime] }
    })

    await Promise.all([
      useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha'),
      useRuntimeInfoStore.getState().fetchRuntimeInfos('beta'),
    ])

    let state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.alpha).toEqual([alphaRuntime])
    expect(state.errorByComputerId.beta).toBe('Computer offline')

    runtimeInfo.mockResolvedValue({ items: [betaRuntime] })
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('beta', { force: true })
    state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.alpha).toEqual([alphaRuntime])
    expect(state.itemsByComputerId.beta).toEqual([betaRuntime])
    expect(state.errorByComputerId.beta).toBeNull()
    expect(runtimeInfo).toHaveBeenLastCalledWith({ computerId: 'beta' })

    runtimeInfo.mockRejectedValueOnce(new Error('Computer offline again'))
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('beta', { force: true })
    state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.beta).toBeUndefined()
    expect(state.errorByComputerId.beta).toBe('Computer offline again')
  })
})

it('does not let an old Server response overwrite the same Computer cache', async () => {
  runtimeInfo.mockReset()
  let resolveOld!: (value: { items: (typeof alphaRuntime)[] }) => void
  runtimeInfo.mockReturnValueOnce(
    new Promise<{ items: (typeof alphaRuntime)[] }>((resolve) => {
      resolveOld = resolve
    }),
  )
  const oldRequest = useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')

  const nextRuntimeInfo = vi.fn().mockResolvedValue({ items: [betaRuntime] })
  getClient.mockReturnValue({ computer: { runtimeInfo: nextRuntimeInfo } })
  await useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')
  resolveOld({ items: [alphaRuntime] })
  await oldRequest

  expect(nextRuntimeInfo).toHaveBeenCalledOnce()
  expect(useRuntimeInfoStore.getState().itemsByComputerId.alpha).toEqual([betaRuntime])
})
