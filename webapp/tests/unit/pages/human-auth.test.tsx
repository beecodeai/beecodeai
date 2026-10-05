import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppState } from '@/hooks/use-app-state'
import { SdkError } from '@/lib/sdk/errors'
import { HumanAuthScreen } from '@/pages/human-auth'

const mocks = vi.hoisted(() => ({
  bootstrap: vi.fn(),
  login: vi.fn(),
  completeInvite: vi.fn(),
  completePasswordReset: vi.fn(),
  getServerUrl: vi.fn(() => 'https://server.example.com:9630/full'),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ auth: mocks }),
}))
vi.mock('@/services/server-url', () => ({ getServerUrl: mocks.getServerUrl }))

function runtime(status: AppState['status'] = 'login'): AppState {
  return {
    status,
    error: null,
    authMessage: null,
    authDraft: null,
    user: null,
    serverBuild: { state: 'ready' },
    setupCanGoBack: false,
    retry: vi.fn(),
    handleSetupComplete: vi.fn(),
    cancelServerSwitch: vi.fn(),
    clearAuthDraft: vi.fn(),
    establishSession: vi.fn(),
    refreshUser: vi.fn(),
    logout: vi.fn(),
    switchServer: vi.fn(),
    refreshServerInfo: vi.fn(),
  }
}

function fillInviteForm(): void {
  fireEvent.change(screen.getByPlaceholderText('邮箱'), { target: { value: 'new@example.test' } })
  fireEvent.change(screen.getByPlaceholderText('显示名称'), { target: { value: 'New Human' } })
  fireEvent.change(screen.getByPlaceholderText('12位邀请码'), {
    target: { value: 'ABCDEFGHIJKL' },
  })
  fireEvent.change(screen.getByPlaceholderText('新密码'), { target: { value: 'password1' } })
  fireEvent.change(screen.getByPlaceholderText('再次输入新密码'), {
    target: { value: 'password1' },
  })
}

function fillResetForm(): void {
  fireEvent.change(screen.getByPlaceholderText('邮箱'), { target: { value: 'user@example.test' } })
  fireEvent.change(screen.getByPlaceholderText('12位重置码'), {
    target: { value: 'ABCDEFGHIJKL' },
  })
  fireEvent.change(screen.getByPlaceholderText('新密码'), { target: { value: 'password1' } })
  fireEvent.change(screen.getByPlaceholderText('再次输入新密码'), {
    target: { value: 'password1' },
  })
}

describe('Human auth forms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.location.hash = ''
  })

  it('uses page-specific complete-code length messages', () => {
    const view = render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fireEvent.change(screen.getByPlaceholderText('12位邀请码'), { target: { value: 'short' } })
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入完整的12位邀请码')

    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    fireEvent.change(screen.getByPlaceholderText('12位重置码'), {
      target: { value: 'too-long-code!' },
    })
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入完整的12位重置码')
    view.unmount()
  })

  it('shows invite-specific action errors and independent visibility controls', async () => {
    mocks.completeInvite.mockRejectedValue({ code: 'ActionRevoked' })
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fillInviteForm()

    const password = screen.getByPlaceholderText('新密码')
    const confirmation = screen.getByPlaceholderText('再次输入新密码')
    fireEvent.click(screen.getByRole('button', { name: '显示新密码' }))
    expect(password).toHaveAttribute('type', 'text')
    expect(confirmation).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: '显示确认密码' }))
    expect(confirmation).toHaveAttribute('type', 'text')

    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('邀请码已撤销，请联系邀请人重新生成'),
    )
  })

  it.each([
    ['ActionEmailMismatch', '邮箱与邀请码不匹配，请确认邀请发送给哪个邮箱'],
    ['AccountDisabled', '该账号已停用，请先在账号管理中恢复'],
  ])('shows the exact invite message for %s', async (code, message) => {
    mocks.completeInvite.mockRejectedValue({ code })
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fillInviteForm()
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
  })

  it.each([
    ['ActionCodeInvalid', '重置码不存在或格式错误'],
    ['ActionEmailMismatch', '邮箱与重置码不匹配，请检查邮箱或重置码'],
    ['ActionAlreadyUsed', '重置码已使用'],
    ['ActionRevoked', '重置码已撤销'],
    ['ActionExpired', '重置码已过期'],
    ['AccountDisabled', '账号已停用，请先由其他用户恢复'],
  ])('shows the exact reset message for %s', async (code, message) => {
    mocks.completePasswordReset.mockRejectedValue({ code })
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    fillResetForm()
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
  })

  it('re-probes health when a concurrent bootstrap already initialized the Server', async () => {
    mocks.bootstrap.mockRejectedValue({ code: 'SystemAlreadyInitialized' })
    const app = runtime('bootstrap')
    render(<HumanAuthScreen runtime={app} />)
    fireEvent.change(screen.getByPlaceholderText('邮箱'), { target: { value: 'a@example.test' } })
    fireEvent.change(screen.getByPlaceholderText('显示名称'), { target: { value: 'Human' } })
    fireEvent.change(screen.getByPlaceholderText('8位部署引导码'), {
      target: { value: 'ABCDEFGH' },
    })
    fireEvent.change(screen.getByPlaceholderText('新密码'), { target: { value: 'password1' } })
    fireEvent.change(screen.getByPlaceholderText('再次输入新密码'), {
      target: { value: 'password1' },
    })

    fireEvent.click(screen.getByRole('button', { name: '创建首位账号' }))

    await waitFor(() => expect(app.retry).toHaveBeenCalledOnce())
  })

  it('keeps invite links working as account registration', () => {
    window.location.hash = '#/invite?code=ABCDEFGHIJKL'
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByRole('heading', { name: '注册账号' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('12位邀请码')).toHaveValue('ABCDEFGHIJKL')
    expect(screen.getByText('使用管理员提供的邀请码创建账号')).toBeInTheDocument()
  })

  it('prefills email and password from the acceptance login link', () => {
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByRole('heading', { name: '登录艺爪编程' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('邮箱')).toHaveValue('acceptance-admin@example.test')
    expect(screen.getByPlaceholderText('密码')).toHaveValue('acceptance-password')
  })

  it('does not prefill acceptance login params without the login link', () => {
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByPlaceholderText('邮箱')).toHaveValue('')
    expect(screen.getByPlaceholderText('密码')).toHaveValue('')
  })

  it('ignores acceptance login params when the screen starts in bootstrap mode', () => {
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    render(<HumanAuthScreen runtime={runtime('bootstrap')} />)

    expect(screen.getByRole('heading', { name: '创建首位账号' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('邮箱')).toHaveValue('')
    expect(screen.getByPlaceholderText('新密码')).toHaveValue('')
  })

  it('clears the acceptance login hash after a successful login', async () => {
    mocks.login.mockResolvedValue({ token: 'acceptance-token' })
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    const app = runtime()
    render(<HumanAuthScreen runtime={app} />)
    fireEvent.click(screen.getByRole('button', { name: '登录艺爪编程' }))

    await waitFor(() => expect(app.establishSession).toHaveBeenCalledOnce())
    expect(window.location.hash).toBe('')
  })

  it.each(['login', 'bootstrap'] as const)('shows the current Server card in %s mode', (status) => {
    const app = runtime(status)
    render(<HumanAuthScreen runtime={app} />)

    expect(screen.getByText('当前服务器')).toBeInTheDocument()
    expect(screen.getByText('https://server.example.com:9630/full')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '更换' }))

    expect(app.switchServer).toHaveBeenCalledWith(
      expect.objectContaining({ mode: status === 'bootstrap' ? 'bootstrap' : 'login' }),
    )
  })

  it('restores the account mode and unsubmitted fields from an in-memory draft', () => {
    const app = runtime()
    app.authDraft = {
      mode: 'reset',
      email: 'human@example.test',
      displayName: '',
      code: 'ABCDEFGHIJKL',
      password: 'password1',
      confirmPassword: 'password1',
      error: '尚未提交',
    }

    render(<HumanAuthScreen runtime={app} />)

    expect(screen.getByRole('heading', { name: '重置密码' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('邮箱')).toHaveValue('human@example.test')
    expect(screen.getByPlaceholderText('12位重置码')).toHaveValue('ABCDEFGHIJKL')
    expect(screen.getByPlaceholderText('新密码')).toHaveValue('password1')
    expect(screen.getByPlaceholderText('再次输入新密码')).toHaveValue('password1')
    expect(screen.getByRole('alert')).toHaveTextContent('尚未提交')
    expect(app.clearAuthDraft).toHaveBeenCalledOnce()
  })

  it('shows the server-provided retry duration for TooManyRequests', async () => {
    mocks.login.mockRejectedValue(
      new SdkError('尝试次数过多，请在 42 秒后重试', 429, 'TooManyRequests', {
        retryAfterSeconds: 42,
      }),
    )
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.change(screen.getByPlaceholderText('邮箱'), {
      target: { value: 'owner@example.test' },
    })
    fireEvent.change(screen.getByPlaceholderText('密码'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: '登录艺爪编程' }))

    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('42')
      expect(alert).toHaveTextContent('秒')
    })
  })
})
