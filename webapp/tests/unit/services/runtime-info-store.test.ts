import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const { runtimeInfo, getClient } = vi.hoisted(() => ({
  runtimeInfo: vi.fn(),
  getClient: vi.fn(),
}))
vi.mock('@/services/agent-client', () => ({ getClient }))

const alphaRuntime = {
  type: 'shared',
  version: '1.0.0',
  registered: true,
  supportsBuiltinModels: true,
}
const betaRuntime = {
  ...alphaRuntime,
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
    runtimeInfo.mockImplementation(async ({ id }: { id: string }) => ({
      items: id === 'alpha' ? [alphaRuntime] : [betaRuntime],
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
      '电脑离线，暂时无法查看编程软件',
    )
  })

  it('keeps one Computer usable when another fails and retries only the failed Computer', async () => {
    runtimeInfo.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'beta') throw new Error('Computer offline')
      return { items: [alphaRuntime] }
    })

    await Promise.all([
      useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha'),
      useRuntimeInfoStore.getState().fetchRuntimeInfos('beta'),
    ])

    let state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.alpha).toEqual([alphaRuntime])
    // 未知异常不上界面原文，统一为中文兜底
    expect(state.errorByComputerId.beta).toBe('暂时无法获取编程软件信息')

    runtimeInfo.mockResolvedValue({ items: [betaRuntime] })
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('beta', { force: true })
    state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.alpha).toEqual([alphaRuntime])
    expect(state.itemsByComputerId.beta).toEqual([betaRuntime])
    expect(state.errorByComputerId.beta).toBeNull()
    expect(runtimeInfo).toHaveBeenLastCalledWith({ id: 'beta' })

    runtimeInfo.mockRejectedValueOnce(new Error('Computer offline again'))
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('beta', { force: true })
    state = useRuntimeInfoStore.getState()
    expect(state.itemsByComputerId.beta).toBeUndefined()
    expect(state.errorByComputerId.beta).toBe('暂时无法获取编程软件信息')
  })

  it('maps unknown errors to a plain-language fallback instead of the raw message', async () => {
    runtimeInfo.mockRejectedValue(new Error('ENOENT: no such file or directory'))

    await useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')

    const state = useRuntimeInfoStore.getState()
    expect(state.errorByComputerId.alpha).toBe('暂时无法获取编程软件信息')
    expect(state.errorByComputerId.alpha).not.toMatch(/ENOENT/)
  })

  it('keeps unknown failures in app diagnostics but keeps the offline state out of them', async () => {
    installAppDiagnostics()

    window.__APP_DIAGNOSTICS__?.clear()
    runtimeInfo.mockRejectedValueOnce(new Error('ENOENT: spawn daemon ENOENT'))
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha')
    expect(useRuntimeInfoStore.getState().errorByComputerId.alpha).toBe('暂时无法获取编程软件信息')
    // UI 隐藏原始错误的同时，诊断日志保留完整 Error 实体（message + stack）
    const unknownReported = (window.__APP_DIAGNOSTICS__?.getErrors() ?? []).find((item) =>
      item.message.includes('ENOENT'),
    )
    expect(unknownReported).toBeDefined()
    expect(unknownReported?.stack).toBeTruthy()

    // 离线是预期业务状态，不得作为异常噪音进入诊断错误缓冲
    window.__APP_DIAGNOSTICS__?.clear()
    runtimeInfo.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    await useRuntimeInfoStore.getState().fetchRuntimeInfos('beta')
    expect(useRuntimeInfoStore.getState().errorByComputerId.beta).toBe(
      '电脑离线，暂时无法查看编程软件',
    )
    expect(window.__APP_DIAGNOSTICS__?.getErrors()).toHaveLength(0)
  })

  it('stores dependencies and marks Git installing without clearing other Computers', async () => {
    runtimeInfo.mockImplementation(async ({ id }: { id: string }) => ({
      items: [alphaRuntime],
      ...(id === 'alpha'
        ? { dependencies: [{ id: 'git-for-windows', status: 'missing', installable: true }] }
        : {}),
    }))

    await Promise.all([
      useRuntimeInfoStore.getState().fetchRuntimeInfos('alpha'),
      useRuntimeInfoStore.getState().fetchRuntimeInfos('beta'),
    ])

    expect(useRuntimeInfoStore.getState().dependenciesByComputerId.alpha).toEqual([
      { id: 'git-for-windows', status: 'missing', installable: true },
    ])
    expect(useRuntimeInfoStore.getState().dependenciesByComputerId.beta).toEqual([])

    useRuntimeInfoStore.getState().markDependencyInstalling('alpha', 'git-for-windows')
    expect(useRuntimeInfoStore.getState().dependenciesByComputerId.alpha?.[0]).toMatchObject({
      status: 'installing',
    })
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
