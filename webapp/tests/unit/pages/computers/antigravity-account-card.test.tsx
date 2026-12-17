import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({
  authStart: vi.fn(),
  authSubmitCode: vi.fn(),
  authCancel: vi.fn(),
  authLogout: vi.fn(),
  fetchRuntimeInfos: vi.fn(),
  toastSuccess: vi.fn(),
  items: [] as Array<{ type: string; login?: { state: string; accountName: string | null } }>,
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ antigravity: sdk }),
}))

vi.mock('@/services/runtime-info-store', () => ({
  useRuntimeInfoStore: {
    getState: () => ({
      fetchRuntimeInfos: sdk.fetchRuntimeInfos,
      itemsByComputerId: { 2: sdk.items },
    }),
  },
}))

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

vi.mock('@/utils/open-link', () => ({
  openLinkInBrowser: vi.fn(async () => undefined),
}))

vi.mock('sonner', () => ({ toast: { success: sdk.toastSuccess } }))

import { AntigravityAccountCard } from '@/pages/computers/antigravity-account-card'

const login = { state: 'none' as const, accountName: null }

function renderCard(
  overrides: Partial<{ state: 'logged-in' | 'none'; accountName: string | null }> = {},
) {
  const value = { ...login, ...overrides }
  const onChanged = vi.fn()
  const view = render(<AntigravityAccountCard computerId={2} login={value} onChanged={onChanged} />)
  return { ...view, onChanged }
}

beforeEach(() => {
  vi.clearAllMocks()
  sdk.items = [{ type: 'antigravity', login: { state: 'none', accountName: null } }]
  sdk.authCancel.mockResolvedValue({ cancelled: true })
  sdk.authLogout.mockResolvedValue({ loggedOut: true })
  sdk.authSubmitCode.mockResolvedValue({ status: 'succeeded' })
  sdk.fetchRuntimeInfos.mockResolvedValue(undefined)
  sdk.authStart.mockImplementation(async ({ attemptId }: { attemptId: string }) => ({
    attemptId,
    url: `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`,
    expiresAt: Date.now() + 600_000,
  }))
})

afterEach(() => {
  cleanup()
})

describe('Google Antigravity 账号行', () => {
  it('未登录：一行 + 「未登录」+ chevron，点行打开登录弹层', async () => {
    renderCard()

    const row = screen.getByRole('button', { name: 'Google Antigravity 账号' })
    expect(row).toHaveTextContent('未登录')

    fireEvent.click(row)

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('登录 Google Antigravity')).toBeInTheDocument()
    await waitFor(() =>
      expect(sdk.authStart).toHaveBeenCalledWith({
        computerId: 2,
        attemptId: expect.any(String),
      }),
    )
    expect(await screen.findByText(/accounts.google.com/)).toBeInTheDocument()
    expect(screen.getByLabelText(/授权码或回调 URL/)).toBeInTheDocument()
  })

  it('已登录：状态带账号名，点行打开退出确认，退出成功刷新 runtimeInfo', async () => {
    const { onChanged } = renderCard({ state: 'logged-in', accountName: 'google@example.com' })

    const row = screen.getByRole('button', { name: 'Google Antigravity 账号' })
    expect(row).toHaveTextContent('已登录 · google@example.com')

    fireEvent.click(row)

    expect(await screen.findByText('退出 Google Antigravity 账号？')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toHaveTextContent('当前账号：google@example.com')
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }))

    await waitFor(() => expect(sdk.authLogout).toHaveBeenCalledWith({ computerId: 2 }))
    await waitFor(() =>
      expect(sdk.fetchRuntimeInfos).toHaveBeenCalledWith(2, { force: true, view: 'manage' }),
    )
    await waitFor(() =>
      expect(sdk.toastSuccess).toHaveBeenCalledWith('已退出 Google Antigravity 账号'),
    )
    expect(onChanged).toHaveBeenCalled()
  })

  it('退出失败：显示重试提示，不提示成功', async () => {
    sdk.authLogout.mockResolvedValue({ loggedOut: false })
    renderCard({ state: 'logged-in', accountName: 'google@example.com' })

    fireEvent.click(screen.getByRole('button', { name: 'Google Antigravity 账号' }))
    fireEvent.click(await screen.findByRole('button', { name: '退出登录' }))

    expect(await screen.findByText('⚠ 退出失败，请重试')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(sdk.toastSuccess).not.toHaveBeenCalled()
  })

  it('登录成功：刷新 runtimeInfo、提示已登录并关闭弹层', async () => {
    const { onChanged } = renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Google Antigravity 账号' }))
    await screen.findByText(/accounts.google.com/)
    fireEvent.change(screen.getByLabelText(/授权码或回调 URL/), { target: { value: 'code-1' } })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))

    await waitFor(() =>
      expect(sdk.authSubmitCode).toHaveBeenCalledWith({
        computerId: 2,
        attemptId: expect.any(String),
        code: 'code-1',
      }),
    )
    await waitFor(() =>
      expect(sdk.fetchRuntimeInfos).toHaveBeenCalledWith(2, { force: true, view: 'manage' }),
    )
    await waitFor(() => expect(sdk.toastSuccess).toHaveBeenCalledWith('Google Antigravity 已登录'))
    expect(onChanged).toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('登录弹层取消会调 authCancel 并关闭', async () => {
    renderCard()

    fireEvent.click(screen.getByRole('button', { name: 'Google Antigravity 账号' }))
    await screen.findByText(/accounts.google.com/)
    const attemptId = sdk.authStart.mock.calls[0][0].attemptId
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(sdk.authCancel).toHaveBeenCalledWith({ computerId: 2, attemptId })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
