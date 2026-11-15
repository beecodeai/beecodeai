import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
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
  localEnabled: false,
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ auth: mocks }),
}))
vi.mock('@/services/server-url', () => ({ getServerUrl: mocks.getServerUrl }))
vi.mock('@/services/local-runtime', () => ({ hasLocalRuntime: () => mocks.localEnabled }))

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

function renderAuth(value: AppState = runtime()) {
  return render(
    <MemoryRouter>
      <HumanAuthScreen runtime={value} />
    </MemoryRouter>,
  )
}

function fillInviteForm(): void {
  fireEvent.change(screen.getByPlaceholderText('填写用户名或邮箱'), {
    target: { value: 'new@example.test' },
  })
  fireEvent.change(screen.getByPlaceholderText('填写显示名称'), { target: { value: 'New Human' } })
  fireEvent.change(screen.getByPlaceholderText('填写 12 位邀请码'), {
    target: { value: 'ABCDEFGHIJKL' },
  })
  fireEvent.change(screen.getByPlaceholderText('设置新密码'), { target: { value: 'password1' } })
}

function fillResetForm(): void {
  fireEvent.change(screen.getByPlaceholderText('填写用户名或邮箱'), {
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

  it('links to the help center from the login footer', () => {
    renderAuth()
    expect(screen.getByRole('link', { name: '遇到问题？帮助中心' })).toHaveAttribute(
      'href',
      '/help',
    )
  })

  it('keeps the local entry next to help on the login footer', () => {
    mocks.localEnabled = true
    const onOpenLocal = vi.fn()
    render(
      <MemoryRouter>
        <HumanAuthScreen runtime={runtime()} onOpenLocal={onOpenLocal} />
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: '本机' }))
    expect(onOpenLocal).toHaveBeenCalled()
    expect(screen.getByRole('link', { name: '遇到问题？帮助中心' })).toBeInTheDocument()
    mocks.localEnabled = false
  })

  it('uses page-specific complete-code length messages', () => {
    const view = renderAuth()
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fireEvent.change(screen.getByPlaceholderText('填写用户名或邮箱'), {
      target: { value: 'new@example.test' },
    })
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
    renderAuth()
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
    ['ActionEmailMismatch', '账号与邀请码不匹配，请确认邀请发给哪个账号'],
    ['AccountDisabled', '该账号已停用，请先在账号管理中恢复'],
  ])('shows the exact invite message for %s', async (code, message) => {
    mocks.completeInvite.mockRejectedValue({ code })
    renderAuth()
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    fillInviteForm()
    fireEvent.click(screen.getByRole('button', { name: '注册账号' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
  })

  it.each([
    ['ActionCodeInvalid', '重置码不存在或格式错误'],
    ['ActionEmailMismatch', '账号与重置码不匹配，请检查账号或重置码'],
    ['ActionAlreadyUsed', '重置码已使用'],
    ['ActionRevoked', '重置码已撤销'],
    ['ActionExpired', '重置码已过期'],
    ['AccountDisabled', '账号已停用，请先由其他用户恢复'],
  ])('shows the exact reset message for %s', async (code, message) => {
    mocks.completePasswordReset.mockRejectedValue({ code })
    renderAuth()
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    fillResetForm()
    fireEvent.click(screen.getByRole('button', { name: '重置密码' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(message))
  })

  it('re-probes health when a concurrent bootstrap already initialized the Server', async () => {
    mocks.bootstrap.mockRejectedValue({ code: 'SystemAlreadyInitialized' })
    const app = runtime('bootstrap')
    renderAuth(app)
    // 认领只填登录码 + 密码：没有账号、显示名与二次确认。
    fireEvent.change(screen.getByPlaceholderText('填写 8 位登录码'), {
      target: { value: 'ABCDEFGH' },
    })
    fireEvent.change(screen.getByPlaceholderText('设置新密码'), { target: { value: 'password1' } })

    fireEvent.click(screen.getByRole('button', { name: '设置密码并进入' }))

    await waitFor(() => expect(app.retry).toHaveBeenCalledOnce())
  })

  it('keeps invite links working as account registration with read-only account and code', () => {
    window.location.hash = '#/invite?code=ABCDEFGHIJKL&account=zhangsan'
    renderAuth()

    expect(screen.getByRole('heading', { name: '注册账号' })).toBeInTheDocument()
    const account = screen.getByPlaceholderText('填写用户名或邮箱')
    expect(account).toHaveValue('zhangsan')
    expect(account).toHaveAttribute('readonly')
    // 账号框下不加说明；只有邀请码下保留「由管理员提供，已自动带入。」。
    expect(screen.queryByText('由管理员提供。')).toBeNull()
    const code = screen.getByPlaceholderText('填写 12 位邀请码')
    expect(code).toHaveValue('ABCDEFGHIJKL')
    expect(code).toHaveAttribute('readonly')
    expect(screen.getByText('由管理员提供，已自动带入。')).toBeInTheDocument()
  })

  it('prefills account and password from the acceptance login link', () => {
    window.location.hash =
      '#/login?acceptance_account=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    renderAuth()

    expect(screen.getByRole('heading', { name: '登录艺爪编程' })).toBeInTheDocument()
    expect(screen.getByPlaceholderText('填写用户名或邮箱')).toHaveValue(
      'acceptance-admin@example.test',
    )
    expect(screen.getByPlaceholderText('填写登录密码')).toHaveValue('acceptance-password')
  })

  it('does not prefill acceptance login params without the login link', () => {
    renderAuth()

    expect(screen.getByPlaceholderText('填写用户名或邮箱')).toHaveValue('')
    expect(screen.getByPlaceholderText('填写登录密码')).toHaveValue('')
  })

  it('uses username-or-email input semantics and rejects an empty account before calling the server', async () => {
    renderAuth()
    const account = screen.getByPlaceholderText('填写用户名或邮箱')
    expect(account).toHaveAttribute('type', 'text')
    expect(account).toHaveAttribute('inputmode', 'email')
    expect(account).toHaveAttribute('autocomplete', 'username')
    expect(screen.getByPlaceholderText('填写登录密码')).toHaveAttribute(
      'autocomplete',
      'current-password',
    )

    fireEvent.click(screen.getByRole('button', { name: '登录' }))
    expect(screen.getByRole('alert')).toHaveTextContent('请输入用户名或邮箱')
    expect(mocks.login).not.toHaveBeenCalled()
  })

  it('ignores acceptance login params when the screen starts in bootstrap mode', () => {
    window.location.hash =
      '#/login?acceptance_account=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    renderAuth(runtime('bootstrap'))

    expect(screen.getByRole('heading', { name: '设置管理员密码' })).toBeInTheDocument()
    // 认领页没有账号字段：登录账号固定是默认管理员。
    expect(screen.queryByPlaceholderText('填写用户名或邮箱')).toBeNull()
    expect(screen.getByPlaceholderText('设置新密码')).toHaveValue('')
  })

  it('shows the built-in admin account on the bootstrap screen', () => {
    const app = runtime('bootstrap')
    app.bootstrapCode = 'ABCD1234'
    renderAuth(app)

    // 用户名只读显示，登录码预填时不出现输入框；不再提示内部域名。
    expect(screen.getByDisplayValue('admin')).toHaveAttribute('readonly')
    expect(screen.queryByText('登录时填 admin 或 admin@beecodeai.local')).toBeNull()
    expect(screen.queryByPlaceholderText('填写 8 位登录码')).toBeNull()
  })

  it('falls back to the bootstrap code input when the plugin gives none', () => {
    renderAuth(runtime('bootstrap'))

    expect(screen.getByPlaceholderText('填写 8 位登录码')).toBeInTheDocument()
  })

  it('clears the acceptance login hash after a successful login', async () => {
    mocks.login.mockResolvedValue({ token: 'acceptance-token' })
    window.location.hash =
      '#/login?acceptance_account=acceptance-admin%40example.test&acceptance_password=acceptance-password'
    const app = runtime()
    renderAuth(app)
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() => expect(app.establishSession).toHaveBeenCalledOnce())
    expect(window.location.hash).toBe('')
  })

  it.each(['login', 'bootstrap'] as const)(
    'does not show a current Server card in %s mode',
    async (status) => {
      const app = runtime(status)
      renderAuth(app)

      expect(screen.queryByText('当前服务器')).not.toBeInTheDocument()
      expect(screen.queryByText('https://server.example.com:9630/full')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: '更换' })).not.toBeInTheDocument()
      expect(app.changeServer).not.toHaveBeenCalled()
    },
  )

  it('shows the server-provided retry duration for TooManyRequests', async () => {
    mocks.login.mockRejectedValue(
      new SdkError('尝试次数过多，请在 42 秒后重试', 429, 'TooManyRequests', {
        retryAfterSeconds: 42,
      }),
    )
    renderAuth()
    fireEvent.change(screen.getByPlaceholderText('填写用户名或邮箱'), {
      target: { value: 'owner@example.test' },
    })
    fireEvent.change(screen.getByPlaceholderText('填写登录密码'), { target: { value: 'password' } })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await waitFor(() => {
      const alert = screen.getByRole('alert')
      expect(alert).toHaveTextContent('42')
      expect(alert).toHaveTextContent('秒')
    })
    expect(mocks.login).toHaveBeenCalledWith({
      account: 'owner@example.test',
      password: 'password',
    })
  })

  it('explains the default admin account from the question mark', () => {
    renderAuth()

    const help = screen.getByRole('button', { name: '登录账号说明' })
    expect(help).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('填管理员给的账号；默认管理员：admin。')).toBeNull()

    fireEvent.click(help)
    expect(help).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('填管理员给的账号；默认管理员：admin。')).toBeInTheDocument()
  })
})
