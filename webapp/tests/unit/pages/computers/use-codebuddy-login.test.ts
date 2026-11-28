import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({
  authStart: vi.fn(),
  authStatus: vi.fn(),
  authCancel: vi.fn(),
  authLogout: vi.fn(),
  fetchRuntimeInfos: vi.fn(),
  items: [] as Array<{ type: string; login?: { state: string; accountName: string | null } }>,
  toastSuccess: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ codebuddy: sdk }),
}))

vi.mock('@/services/runtime-info-store', () => ({
  useRuntimeInfoStore: {
    getState: () => ({
      fetchRuntimeInfos: sdk.fetchRuntimeInfos,
      itemsByComputerId: { 2: sdk.items },
    }),
  },
}))

vi.mock('@/utils/open-link', () => ({
  openLinkInBrowser: vi.fn(async () => undefined),
}))

vi.mock('sonner', () => ({ toast: { success: sdk.toastSuccess } }))

vi.mock('uuid', () => ({ v4: () => '11111111-1111-4111-8111-111111111111' }))

import { useCodeBuddyLogin } from '@/pages/computers/use-codebuddy-login'
import { openLinkInBrowser } from '@/utils/open-link'

const attemptId = '11111111-1111-4111-8111-111111111111'

function renderLogin(login: { state: 'logged-in' | 'none'; accountName: string | null }) {
  return renderHook(() => useCodeBuddyLogin({ computerId: 2, login, onChanged: vi.fn() }))
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.clearAllMocks()
  sdk.items = [{ type: 'codebuddy', login: { state: 'none', accountName: null } }]
  sdk.authCancel.mockResolvedValue({ cancelled: true })
  sdk.fetchRuntimeInfos.mockResolvedValue(undefined)
  sdk.authStatus.mockResolvedValue({ status: 'pending' })
  sdk.authStart.mockImplementation(async () => ({
    attemptId,
    authUrl: 'https://auth.example.test',
    expiresAt: Date.now() + 300_000,
    linkExpiresAt: Date.now() + 60_000,
  }))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useCodeBuddyLogin', () => {
  it('counts down to zero, then verifies instead of showing a negative or 0 second wait', async () => {
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('internal')
    })
    expect(result.current.sheet).toBe('waiting')
    expect(result.current.secondsLeft).toBeGreaterThan(50)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000)
    })

    expect(result.current.secondsLeft).toBeGreaterThanOrEqual(0)
    await waitFor(() => expect(result.current.sheet).toBe('expired'))
    expect(sdk.fetchRuntimeInfos).toHaveBeenCalledWith(2, { force: true, view: 'manage' })
  })

  it('switches to logged-in when the session appeared before the deadline check', async () => {
    sdk.items = [{ type: 'codebuddy', login: { state: 'logged-in', accountName: '测试昵称' } }]
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('internal')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000)
    })

    await waitFor(() => expect(result.current.sheet).toBe('none'))
    expect(sdk.toastSuccess).toHaveBeenCalledWith('CodeBuddy 已登录')
  })

  it('re-checks the login state before regenerating, so a fresh session is not logged out', async () => {
    sdk.items = [{ type: 'codebuddy', login: { state: 'logged-in', accountName: '测试昵称' } }]
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.regenerate()
    })

    expect(sdk.fetchRuntimeInfos).toHaveBeenCalled()
    expect(sdk.authStart).not.toHaveBeenCalled()
    await waitFor(() => expect(result.current.sheet).toBe('none'))
  })

  it('still opens a new attempt when the re-check says signed out', async () => {
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.regenerate()
    })

    expect(sdk.authStart).toHaveBeenCalledWith(
      expect.objectContaining({ computerId: 2, environment: 'internal' }),
    )
  })

  it('cancels the attempt when the sheet is closed while waiting', async () => {
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('external')
    })
    await act(async () => {
      result.current.close()
    })

    expect(sdk.authCancel).toHaveBeenCalledWith({ computerId: 2, attemptId })
    expect(result.current.sheet).toBe('none')
  })

  it('keeps the daemon Chinese reason and the raw detail for the failure state', async () => {
    sdk.authStatus.mockResolvedValue({
      status: 'failed',
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('internal')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })

    await waitFor(() => expect(result.current.sheet).toBe('failed'))
    expect(result.current.error).toBe('CodeBuddy 登录未完成，请重试')
    expect(result.current.errorDetail).toBe('Authentication failed')
  })

  it('reports logout failure instead of claiming success', async () => {
    sdk.authLogout.mockResolvedValue({ loggedOut: false })
    const { result } = renderLogin({ state: 'logged-in', accountName: '测试昵称' })

    await act(async () => {
      await result.current.logout()
    })

    expect(result.current.sheet).toBe('logout-failed')
    expect(sdk.toastSuccess).not.toHaveBeenCalled()
  })
  it('「重新打开登录页面」只重开当前链接，不发起新尝试', async () => {
    const { result } = renderLogin({ state: 'none', accountName: null })
    await act(async () => {
      await result.current.chooseSite('internal')
    })
    await waitFor(() => expect(result.current.sheet).toBe('waiting'))
    vi.mocked(openLinkInBrowser).mockClear()

    await act(async () => {
      result.current.reopenLink()
      await Promise.resolve()
    })

    expect(openLinkInBrowser).toHaveBeenCalledWith('https://auth.example.test')
    expect(sdk.authStart).toHaveBeenCalledTimes(1)
  })
  it('只读账号被拒时不叠「登录失败」，交给全局只读弹窗', async () => {
    sdk.authStart.mockRejectedValue({ code: 'ReadOnlyAccount', message: '只读账号' })
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('internal')
    })

    expect(result.current.sheet).toBe('none')
  })
  it('轮询被只读拒绝时先取消尝试再关弹层', async () => {
    sdk.authStatus.mockRejectedValue({ code: 'ReadOnlyAccount', message: '只读账号' })
    const { result } = renderLogin({ state: 'none', accountName: null })

    await act(async () => {
      await result.current.chooseSite('internal')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })

    await waitFor(() => expect(result.current.sheet).toBe('none'))
    expect(sdk.authCancel).toHaveBeenCalledWith({ computerId: 2, attemptId })
  })
})
