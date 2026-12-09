import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sdk = vi.hoisted(() => ({
  authStart: vi.fn(),
  authStatus: vi.fn(),
  authCancel: vi.fn(),
  authLogout: vi.fn(),
  fetchRuntimeInfos: vi.fn(),
  items: [] as Array<{ type: string; login?: { state: string; accountName: string | null } }>,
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

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

vi.mock('@/utils/open-link', () => ({
  openLinkInBrowser: vi.fn(async () => undefined),
}))

import { CodeBuddyAccountCard } from '@/pages/computers/codebuddy-account-card'

const login = { state: 'none' as const, accountName: null }

function renderCard(
  overrides: Partial<{ state: 'logged-in' | 'none'; accountName: string | null }> = {},
) {
  const value = { ...login, ...overrides }
  return render(<CodeBuddyAccountCard computerId={2} login={value} onChanged={vi.fn()} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  sdk.items = []
  sdk.authCancel.mockResolvedValue({ cancelled: true })
  sdk.authLogout.mockResolvedValue({ loggedOut: true })
  sdk.authStart.mockResolvedValue({
    attemptId: '11111111-1111-4111-8111-111111111111',
    authUrl: 'https://auth.example.test',
    expiresAt: Date.now() + 300_000,
    linkExpiresAt: Date.now() + 60_000,
  })
})

afterEach(() => {
  cleanup()
})

describe('CodeBuddy 账号行', () => {
  it('未登录：一行 + 「未登录」+ chevron，点行打开站点弹层', async () => {
    renderCard()

    const row = screen.getByRole('button', { name: 'CodeBuddy 账号' })
    expect(row).toHaveTextContent('未登录')
    expect(row).not.toHaveTextContent('取消')

    fireEvent.click(row)

    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByText('登录 CodeBuddy')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /国内站/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /国际站/ })).toBeInTheDocument()
    // content 变体没有底部「取消」
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
  })

  it('已登录：状态带账号名，点行打开 confirm，退出按钮是浅红 destructive', async () => {
    renderCard({ state: 'logged-in', accountName: '测试昵称' })

    const row = screen.getByRole('button', { name: 'CodeBuddy 账号' })
    expect(row).toHaveTextContent('已登录 · 测试昵称')

    fireEvent.click(row)

    expect(await screen.findByText('退出 CodeBuddy 账号？')).toBeInTheDocument()
    const logout = screen.getByRole('button', { name: '退出登录' })
    expect(logout.className).toContain('bg-red-50')
    expect(screen.getByRole('button', { name: '取消' })).toBeInTheDocument()
  })

  it('长账号名只截断状态文字，chevron 仍在行内', () => {
    const longName = '测试昵称的超级长的公司账号名称二零二六年版'
    renderCard({ state: 'logged-in', accountName: longName })

    const row = screen.getByRole('button', { name: 'CodeBuddy 账号' })
    const status = row.querySelector('.truncate')
    expect(status).toHaveTextContent(`已登录 · ${longName}`)
    expect(row.querySelectorAll('svg').length).toBeGreaterThan(0)
  })

  it('站点选项按站点发起对应 environment', async () => {
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'CodeBuddy 账号' }))
    fireEvent.click(await screen.findByRole('button', { name: /国内站/ }))

    await waitFor(() =>
      expect(sdk.authStart).toHaveBeenCalledWith(
        expect.objectContaining({ computerId: 2, environment: 'internal' }),
      ),
    )
    expect(await screen.findByText(/正在生成登录链接|剩余/)).toBeInTheDocument()
  })
  it('登录失败就地显示原因 + 原始错误 + 复制，不再打开二级弹层', async () => {
    sdk.authStatus.mockResolvedValue({
      status: 'failed',
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'CodeBuddy 账号' }))
    fireEvent.click(await screen.findByRole('button', { name: /国内站/ }))

    const dialog = await screen.findByRole('dialog', {}, { timeout: 5000 })
    // 失败文案要等状态机的 1s authStatus 轮询；waitFor 默认预算也是 1s，负载下必然竞态。
    await waitFor(() => expect(dialog).toHaveTextContent('CodeBuddy 登录未完成，请重试'), {
      timeout: 5000,
    })
    expect(dialog).toHaveTextContent('Authentication failed')
    // 失败只有一个状态：原始错误就地展开 + 复制图标，没有「查看详情」二级弹层。
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
    expect(screen.getByRole('button', { name: '复制错误信息' })).toBeInTheDocument()
  })
  it('关闭失败弹层回到页面，不残留弹层、不重新发起登录', async () => {
    sdk.authStatus.mockResolvedValue({
      status: 'failed',
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'CodeBuddy 账号' }))
    fireEvent.click(await screen.findByRole('button', { name: /国内站/ }))
    const dialog = await screen.findByRole('dialog', {}, { timeout: 5000 })
    // 同上：文案出现依赖 1s 轮询，不能压默认 1s 预算。
    await waitFor(() => expect(dialog).toHaveTextContent('Authentication failed'), {
      timeout: 5000,
    })

    fireEvent.click(screen.getByRole('button', { name: '关闭' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: 'CodeBuddy 账号' })).toBeInTheDocument()
    // 关闭不重新发起登录
    expect(sdk.authStart).toHaveBeenCalledTimes(1)
  })
})
