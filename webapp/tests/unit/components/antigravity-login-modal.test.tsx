import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AntigravityLoginModal } from '@/components/antigravity-login-modal'
import { getClient } from '@/services/agent-client'
import { openLinkInBrowser } from '@/utils/open-link'

vi.mock('@/services/agent-client', () => ({ getClient: vi.fn() }))
vi.mock('@/utils/open-link', () => ({ openLinkInBrowser: vi.fn() }))
vi.mock('@/hooks/use-clipboard', () => ({ useClipboard: () => ({ copy: vi.fn(), copied: false }) }))

const mockGetClient = vi.mocked(getClient)
const mockOpenLinkInBrowser = vi.mocked(openLinkInBrowser)

const sdk = {
  authStart: vi.fn(),
  authSubmitCode: vi.fn(),
  authCancel: vi.fn(),
}

function renderModal(overrides: Partial<Parameters<typeof AntigravityLoginModal>[0]> = {}) {
  return render(
    <AntigravityLoginModal
      open
      onOpenChange={vi.fn()}
      computerId={3}
      onSucceeded={vi.fn()}
      {...overrides}
    />,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mockGetClient.mockReturnValue({ antigravity: sdk } as never)
  sdk.authStart.mockImplementation(async ({ attemptId }: { attemptId: string }) => ({
    attemptId,
    url: `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`,
    expiresAt: Date.now() + 600_000,
  }))
  sdk.authSubmitCode.mockResolvedValue({ status: 'succeeded' })
  sdk.authCancel.mockResolvedValue({ cancelled: true })
})

describe('AntigravityLoginModal', () => {
  it('打开即调 authStart，展示授权链接、打开/复制入口与授权码输入框', async () => {
    renderModal()

    await waitFor(() =>
      expect(sdk.authStart).toHaveBeenCalledWith({
        computerId: 3,
        attemptId: expect.any(String),
      }),
    )
    const attemptId = sdk.authStart.mock.calls[0][0].attemptId
    const url = `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`
    expect(await screen.findByText(url)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '打开 Google 授权页' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '复制链接' })).toBeInTheDocument()
    expect(screen.getByLabelText('授权码')).toBeInTheDocument()

    expect(mockOpenLinkInBrowser).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '完成登录' })).toBeDisabled()
    fireEvent.click(screen.getByRole('link', { name: '打开 Google 授权页' }))
    expect(mockOpenLinkInBrowser).toHaveBeenCalledWith(url)

    expect(mockOpenLinkInBrowser).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/Google AI Studio/)
  })

  it('关闭后迟到的授权链接不会打开浏览器', async () => {
    const pending = Promise.withResolvers<{ url: string }>()
    sdk.authStart.mockReturnValueOnce(pending.promise)
    renderModal()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    pending.resolve({ url: 'https://accounts.google.com/' })
    await waitFor(() => expect(sdk.authCancel).toHaveBeenCalledTimes(2))
    expect(mockOpenLinkInBrowser).not.toHaveBeenCalled()
  })

  it('提交授权码成功：调 authSubmitCode（去首尾空白），成功后回调并关闭', async () => {
    const onOpenChange = vi.fn()
    const onSucceeded = vi.fn()
    renderModal({ onOpenChange, onSucceeded })

    await screen.findByText(/accounts.google.com/)
    const attemptId = sdk.authStart.mock.calls[0][0].attemptId
    fireEvent.change(screen.getByLabelText('授权码'), {
      target: { value: '  auth-code-001  ' },
    })
    fireEvent.keyDown(screen.getByLabelText('授权码'), { key: 'Enter' })

    await waitFor(() =>
      expect(sdk.authSubmitCode).toHaveBeenCalledWith({
        computerId: 3,
        attemptId,
        code: 'auth-code-001',
      }),
    )
    await waitFor(() => expect(onSucceeded).toHaveBeenCalledTimes(1))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(sdk.authCancel).not.toHaveBeenCalled()
  })

  it('提交失败：弹层内显示可读错误与原始详情、不关闭；点重试重新 authStart 拿新链接', async () => {
    sdk.authSubmitCode.mockResolvedValueOnce({
      status: 'failed',
      error: '授权码无效，请重试',
      errorDetail: 'invalid_grant: bad code',
    })
    const onOpenChange = vi.fn()
    renderModal({ onOpenChange })

    await screen.findByText(/accounts.google.com/)
    const firstAttemptId = sdk.authStart.mock.calls[0][0].attemptId
    fireEvent.change(screen.getByLabelText('授权码'), { target: { value: 'bad-code' } })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))

    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog).toHaveTextContent('授权码无效，请重试'))
    expect(dialog).toHaveTextContent('invalid_grant: bad code')
    expect(screen.getByRole('button', { name: '复制错误信息' })).toBeInTheDocument()
    expect(onOpenChange).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(sdk.authStart).toHaveBeenCalledTimes(2))
    const secondAttemptId = sdk.authStart.mock.calls[1][0].attemptId
    expect(secondAttemptId).not.toBe(firstAttemptId)
    expect(
      await screen.findByText(
        `https://accounts.google.com/o/oauth2/auth?attempt=${secondAttemptId}`,
      ),
    ).toBeInTheDocument()
    expect((screen.getByLabelText('授权码') as HTMLInputElement).value).toBe('')
    expect(dialog).not.toHaveTextContent('授权码无效，请重试')
  })

  it('过期状态给出明确文案并允许重试', async () => {
    sdk.authSubmitCode.mockResolvedValue({ status: 'expired' })
    const onOpenChange = vi.fn()
    renderModal({ onOpenChange })

    await screen.findByText(/accounts.google.com/)
    fireEvent.change(screen.getByLabelText('授权码'), { target: { value: 'code' } })
    fireEvent.click(screen.getByRole('button', { name: '完成登录' }))

    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog).toHaveTextContent('登录链接已过期，请重试'))
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })

  it('取消关闭会调 authCancel 取消服务端尝试', async () => {
    const onOpenChange = vi.fn()
    renderModal({ onOpenChange })

    await screen.findByText(/accounts.google.com/)
    const attemptId = sdk.authStart.mock.calls[0][0].attemptId
    fireEvent.click(screen.getByRole('button', { name: '取消' }))

    expect(sdk.authCancel).toHaveBeenCalledWith({ computerId: 3, attemptId })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('authStart 失败时显示错误并可重试', async () => {
    sdk.authStart
      .mockRejectedValueOnce(new Error('等待 Google 授权链接超时'))
      .mockImplementation(async ({ attemptId }: { attemptId: string }) => ({
        attemptId,
        url: `https://accounts.google.com/o/oauth2/auth?attempt=${attemptId}`,
        expiresAt: Date.now() + 600_000,
      }))
    renderModal()

    expect(await screen.findByText(/等待 Google 授权链接超时/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))

    await waitFor(() => expect(sdk.authStart).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/accounts.google.com/)).toBeInTheDocument()
  })

  it('提交中按钮显示 loading 且禁用，避免重复提交', async () => {
    let resolveSubmit!: (value: unknown) => void
    sdk.authSubmitCode.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve
        }),
    )
    renderModal()

    await screen.findByText(/accounts.google.com/)
    fireEvent.change(screen.getByLabelText('授权码'), { target: { value: 'code' } })
    const submit = screen.getByRole('button', { name: '完成登录' })
    fireEvent.click(submit)

    await waitFor(() => expect(submit).toBeDisabled())
    resolveSubmit({ status: 'succeeded' })
    await waitFor(() => expect(sdk.authSubmitCode).toHaveBeenCalledTimes(1))
  })
})
