import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LocalRuntimeStatus } from '@/services/local-runtime'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  appAddListener: vi.fn(),
}))

vi.mock('@capacitor/app', () => ({
  App: { addListener: mocks.appAddListener },
}))

vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => true,
  localRuntime: { status: mocks.status },
}))

import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'

/** 本机状态只取与「后台运行」卡相关的字段，其余给最小可用的值。 */
function localStatus(ignoring: boolean): LocalRuntimeStatus {
  return {
    mode: 'server',
    server: {
      state: 'running',
      installed: true,
      detail: '',
      addresses: [],
      bootstrapCode: null,
      search: 'ok',
    },
    daemon: { state: 'running', detail: '', computerId: 1, serverUrl: 'http://127.0.0.1:9630' },
    adb: { available: true, state: 'connected', detail: '', paired: true },
    battery: { ignoring },
    autoStart: false,
    autoStartPlatform: 'default',
    storage: { state: 'prompt' },
    version: 'test',
  } as unknown as LocalRuntimeStatus
}

function nativeResumeHandler(): () => void {
  const call = mocks.appAddListener.mock.calls.find((item) => item[0] === 'resume')
  return call?.[1] as () => void
}

describe('useLocalRuntimeStatus — 从系统设置返回', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // 安卓真机上系统设置盖在 App 上时，WebView 的 visibilitychange 不触发，
    // 回前台只有 Capacitor 的原生 resume 这一条信号。
    ;(window as unknown as { Capacitor: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: () => true,
    }
  })

  it('收到原生 resume 后重读状态：后台运行卡片由「未设置」变「已设置」', async () => {
    mocks.status.mockResolvedValue(localStatus(false))
    const { result } = renderHook(() => useLocalRuntimeStatus())

    await waitFor(() => expect(result.current.status?.battery.ignoring).toBe(false))
    await waitFor(() => expect(mocks.appAddListener).toHaveBeenCalled())

    mocks.status.mockResolvedValue(localStatus(true))
    await act(async () => {
      nativeResumeHandler()()
    })

    await waitFor(() => expect(result.current.status?.battery.ignoring).toBe(true))
    expect(mocks.status).toHaveBeenCalledTimes(2)
  })
})
