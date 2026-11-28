import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CodeBuddyLoginModal } from '@/components/codebuddy-login-modal'
import { getClient } from '@/services/agent-client'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))

const mockGetClient = vi.mocked(getClient)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)

const sdk = {
  authStart: vi.fn(),
  authStatus: vi.fn(),
  authCancel: vi.fn(),
}

function renderModal(overrides: Partial<Parameters<typeof CodeBuddyLoginModal>[0]> = {}) {
  return render(
    <CodeBuddyLoginModal
      open
      onOpenChange={vi.fn()}
      computerId={3}
      onVerify={vi.fn().mockResolvedValue(false)}
      onSucceeded={vi.fn()}
      {...overrides}
    />,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetClient.mockReturnValue({ codebuddy: sdk } as never)
  sdk.authStart.mockResolvedValue({
    attemptId: '11111111-1111-4111-8111-111111111111',
    authUrl: 'https://auth.example.test/login',
    expiresAt: Date.now() + 300_000,
    linkExpiresAt: Date.now() + 60_000,
  })
  sdk.authStatus.mockResolvedValue({ status: 'pending' })
  sdk.authCancel.mockResolvedValue({ cancelled: true })
})

describe('CodeBuddyLoginModal', () => {
  it('站点选项就是动作：国内站主选项，点它用 internal 环境发起登录', async () => {
    renderModal()

    expect(screen.getByText('国内站')).toBeInTheDocument()
    expect(screen.getByText('国际站')).toBeInTheDocument()
    expect(screen.queryByText(/企业|iOA|自托管/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /国内站/ }))

    await waitFor(() =>
      expect(sdk.authStart).toHaveBeenCalledWith(
        expect.objectContaining({ computerId: 3, environment: 'internal' }),
      ),
    )
    await waitFor(() =>
      expect(mockOpenLinkInBrowser).toHaveBeenCalledWith('https://auth.example.test/login'),
    )
  })

  it('失败只有一个状态：就地展示原始错误 + 复制图标，没有「查看详情」二级弹层', async () => {
    sdk.authStatus.mockResolvedValue({
      status: 'failed',
      error: 'CodeBuddy 登录未完成，请重试',
      errorDetail: 'Authentication failed',
    })
    renderModal()

    fireEvent.click(screen.getByRole('button', { name: /国内站/ }))

    await waitFor(() => expect(screen.getByText('Authentication failed')).toBeInTheDocument(), {
      timeout: 5_000,
    })
    expect(screen.queryByRole('button', { name: '查看详情' })).toBeNull()
    expect(screen.getByRole('button', { name: '复制错误信息' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新生成链接' })).toBeInTheDocument()
  })

  it('生成中不可关闭：Esc 与遮罩都被 busy 拦住', async () => {
    let resolveStart!: (value: unknown) => void
    sdk.authStart.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve
        }),
    )
    const onOpenChange = vi.fn()
    const { container } = renderModal({ onOpenChange })

    fireEvent.click(screen.getByRole('button', { name: /国内站/ }))
    expect((await screen.findAllByText('正在生成登录链接…')).length).toBeGreaterThan(0)

    fireEvent.keyDown(container.ownerDocument, { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()

    resolveStart({
      attemptId: '11111111-1111-4111-8111-111111111111',
      authUrl: 'https://auth.example.test/login',
      expiresAt: Date.now() + 300_000,
      linkExpiresAt: Date.now() + 60_000,
    })
  })
})
