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
    user: null,
    serverBuild: { state: 'ready' },
    setupCanGoBack: false,
    bootstrapCode: null,
    retry: vi.fn(),
    handleSetupComplete: vi.fn(),
    cancelServerSwitch: vi.fn(),
    establishSession: vi.fn(),
    refreshUser: vi.fn(),
    logout: vi.fn(),
    connectServer: vi.fn(),
    changeServer: vi.fn(),
    switchServer: vi.fn(),
  }
}

function fillInviteForm(): void {
  fireEvent.change(screen.getByPlaceholderText('填写邀请码对应的邮箱'), {
    target: { value: 'new@example.test' },
  })
  fireEvent.change(screen.getByPlaceholderText('填写显示名称'), { target: { value: 'New Human' } })
  fireEvent.change(screen.getByPlaceholderText('填写 12 位邀请码'), {
    target: { value: 'ABCDEFGHIJKL' },
  })
  fireEvent.change(screen.getByPlaceholderText('设置新密码'), { target: { value: 'password1' } })
}

function fillResetForm(): void {
  fireEvent.change(screen.getByPlaceholderText('填写重置码对应的邮箱'), {
    target: { value: 'user@example.test' },
  })
  fireEvent.change(screen.getByPlaceholderText('填写 12 位重置码'), {
    target: { value: 'ABCDEFGHIJKL' },
  })
  fireEvent.change(screen.getByPlaceholderText('设置新密码'), { target: { value: 'password1' } })
}

describe('Human auth forms', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.location.hash = ''
  })

  it('uses page-specific complete-code length messages', () => {
    const view = render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fireEvent.change(screen.getByPlaceholderText('填写 12 位邀请码'), {
      target: { value: 'short' },
    })
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入完整的 12 位邀请码')

    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    fireEvent.change(screen.getByPlaceholderText('填写 12 位重置码'), {
      target: { value: 'too-long-code!' },
    })
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入完整的 12 位重置码')
    view.unmount()
  })

  it('shows invite-specific action errors and toggles the new password visibility', async () => {
    mocks.completeInvite.mockRejectedValue({ code: 'ActionRevoked' })
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fillInviteForm()

    // 只有一处密码框：去掉二次确认后不再有两套可见性开关。
    const password = screen.getByPlaceholderText('设置新密码')
    expect(password).toHaveAttribute('type', 'password')
    fireEvent.click(screen.getByRole('button', { name: '显示密码' }))
    expect(password).toHaveAttribute('type', 'text')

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
    // 认领只填登录码 + 密码：没有邮箱、显示名与二次确认。
    fireEvent.change(screen.getByPlaceholderText('填写 8 位登录码'), {
      target: { value: 'ABCDEFGH' },
    })
    fireEvent.change(screen.getByPlaceholderText('设置新密码'), { target: { value: 'password1' } })

    fireEvent.click(screen.getByRole('button', { name: '设置密码并进入' }))

    await waitFor(() => expect(app.retry).toHaveBeenCalledOnce())
  })

  it('keeps invite links working as account registration with a read-only code', () => {
    window.location.hash = '#/invite?code=ABCDEFGHIJKL'
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByRole('heading', { name: '注册账号' })).toBeInTheDocument()
    const code = screen.getByPlaceholderText('填写 12 位邀请码')
    expect(code).toHaveValue('ABCDEFGHIJKL')
    expect(code).toHaveAttribute('readonly')
    expect(screen.getByText('由管理员提供，已自动带入。')).toBeInTheDocument()
  })

  it('prefills email and password from the acceptance login link', () => {
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByRole('heading', { name: '登录艺爪编程' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('填写登录邮箱')).toHaveValue('acceptance-admin@example.test')
    expect(screen.getByPlaceholderText('填写登录密码')).toHaveValue('acceptance-password')
  })

  it('does not prefill acceptance login params without the login link', () => {
    render(<HumanAuthScreen runtime={runtime()} />)

    expect(screen.getByPlaceholderText('填写登录邮箱')).toHaveValue('')
    expect(screen.getByPlaceholderText('填写登录密码')).toHaveValue('')
  })

  it('ignores acceptance login params when the screen starts in bootstrap mode', () => {
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    render(<HumanAuthScreen runtime={runtime('bootstrap')} />)

    expect(screen.getByRole('heading', { name: '设置管理员密码' })).toBeInTheDocument()
    // 认领页没有邮箱字段：登录账号固定是内置管理员。
    expect(screen.queryByPlaceholderText('填写登录邮箱')).toBeNull()
    expect(screen.getByPlaceholderText('设置新密码')).toHaveValue('')
  })

  it('shows the built-in admin account on the bootstrap screen', () => {
    const app = runtime('bootstrap')
    app.bootstrapCode = 'ABCD1234'
    render(<HumanAuthScreen runtime={app} />)

    // 用户名只读显示，登录码预填时不出现输入框。
    expect(screen.getByDisplayValue('admin')).toHaveAttribute('readonly')
    expect(screen.getByText('登录时填 admin 或 admin@beecodeai.local')).toBeInTheDocument()
    expect(screen.queryByPlaceholderText('填写 8 位登录码')).toBeNull()
  })

  it('falls back to the bootstrap code input when the plugin gives none', () => {
    render(<HumanAuthScreen runtime={runtime('bootstrap')} />)

    expect(screen.getByPlaceholderText('填写 8 位登录码')).toBeInTheDocument()
  })

  it('clears the acceptance login hash after a successful login', async () => {
    mocks.login.mockResolvedValue({ token: 'acceptance-token' })
    window.location.hash =
      '#/login?acceptance_email=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    const app = runtime()
    render(<HumanAuthScreen runtime={app} />)
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() => expect(app.establishSession).toHaveBeenCalledOnce())
    expect(window.location.hash).toBe('')
  })

  it.each(['login', 'bootstrap'] as const)(
    'shows the current Server card in %s mode',
    async (status) => {
      const app = runtime(status)
      render(<HumanAuthScreen runtime={app} />)

      expect(screen.getByText('当前服务器')).toBeInTheDocument()
      expect(screen.getByText('https://server.example.com:9630/full')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: '更换' }))

      await waitFor(() => expect(app.changeServer).toHaveBeenCalledOnce())
    },
  )

  it('shows the server-provided retry duration for TooManyRequests', async () => {
    mocks.login.mockRejectedValue(
      new SdkError('尝试次数过多，请在 42 秒后重试', 429, 'TooManyRequests', {
        retryAfterSeconds: 42,
      }),
    )
    render(<HumanAuthScreen runtime={runtime()} />)
    fireEvent.change(screen.getByPlaceholderText('填写登录邮箱'), {
      target: { value: 'owner@example.test' },
    })
    fireEvent.change(screen.getByPlaceholderText('填写登录密码'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('42')
      expect(alert).toHaveTextContent('秒')
    })
  })

  it('explains the built-in admin email from the question mark', () => {
    render(<HumanAuthScreen runtime={runtime()} />)

    const help = screen.getByRole('button', { name: '管理员账号说明' })
    expect(help).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('管理员默认邮箱：admin@beecodeai.local')).toBeNull()

    fireEvent.click(help)
    expect(help).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('管理员默认邮箱：admin@beecodeai.local')).toBeInTheDocument()
  })
})
