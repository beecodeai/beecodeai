import { Eye, EyeOff, KeyRound, LogIn, Server, UserPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button, Input } from '@/components/ui'
import type { AppState, AuthScreenMode } from '@/hooks/use-app-state'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { hasLocalRuntime } from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

const COMMON_ERROR_MESSAGES: Record<string, string> = {
  AccountNotFound: '账号不存在',
  PasswordIncorrect: '密码错误',
  AccountDisabled: '账号已停用，请联系其他用户恢复',
  BootstrapCodeInvalid: '登录码不正确',
  OwnerNotClaimed: '管理员还没有设置密码，请先用登录码设置管理员密码',
  AccountAlreadyExists: '该邮箱已有账号，请直接登录',
}

function actionErrorMessage(mode: AuthScreenMode, code: string): string | undefined {
  if (mode !== 'invite' && mode !== 'reset') return COMMON_ERROR_MESSAGES[code]
  const messages =
    mode === 'invite'
      ? {
          ...COMMON_ERROR_MESSAGES,
          ActionCodeInvalid: '邀请码不存在或格式错误',
          ActionEmailMismatch: '邮箱与邀请码不匹配，请确认邀请发送给哪个邮箱',
          ActionAlreadyUsed: '邀请码已使用，请联系邀请人重新生成',
          ActionRevoked: '邀请码已撤销，请联系邀请人重新生成',
          ActionExpired: '邀请码已过期，请联系邀请人重新生成',
          AccountDisabled: '该账号已停用，请先在账号管理中恢复',
        }
      : {
          ...COMMON_ERROR_MESSAGES,
          ActionCodeInvalid: '重置码不存在或格式错误',
          ActionEmailMismatch: '邮箱与重置码不匹配，请检查邮箱或重置码',
          ActionAlreadyUsed: '重置码已使用',
          ActionRevoked: '重置码已撤销',
          ActionExpired: '重置码已过期',
          AccountDisabled: '账号已停用，请先由其他用户恢复',
        }
  return messages[code as keyof typeof messages]
}

function fragmentMode(): { mode: AuthScreenMode | null; code: string } {
  const match = /^#\/(invite|password-reset)(?:\?(.*))?$/.exec(window.location.hash)
  if (!match) return { mode: null, code: '' }
  return {
    mode: match[1] === 'invite' ? 'invite' : 'reset',
    code: new URLSearchParams(match[2] ?? '').get('code') ?? '',
  }
}

/**
 * 验收环境登录链接参数（hash：#/login?acceptance_email=...&acceptance_password=...）。
 * 参数名带 acceptance_ 前缀，仅供本地验收环境预填，不是正式用户参数。
 */
function acceptanceLoginPrefill(): { email: string; password: string } | null {
  const match = /^#\/login(?:\?(.*))?$/.exec(window.location.hash)
  if (!match) return null
  const params = new URLSearchParams(match[1] ?? '')
  const email = params.get('acceptance_email') ?? ''
  const password = params.get('acceptance_password') ?? ''
  return email || password ? { email, password } : null
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

export function HumanAuthScreen({
  runtime,
  onOpenLocal,
}: {
  runtime: AppState
  /** 手机服务端版：登录前进本机页的入口（停止服务、换服务器、看日志都在那里）。 */
  onOpenLocal?: () => void
}) {
  const local = hasLocalRuntime()
  const fragment = useMemo(fragmentMode, [])
  const acceptancePrefill = useMemo(acceptanceLoginPrefill, [])
  const initialMode = runtime.status === 'bootstrap' ? 'bootstrap' : (fragment.mode ?? 'login')
  const [mode, setMode] = useState<AuthScreenMode>(initialMode)
  const loginPrefill = initialMode === 'login' ? acceptancePrefill : null
  const [email, setEmail] = useState(loginPrefill?.email ?? '')
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState(runtime.bootstrapCode ?? fragment.code)
  const [password, setPassword] = useState(loginPrefill?.password ?? '')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState(runtime.authMessage ?? '')
  const serverUrl = getServerUrl()

  // 认领只设密码：不再要邮箱与显示名，也不做二次确认（设置密码的入口只有这一处）。
  const requiresProfile = mode === 'invite'
  const requiresCode = mode !== 'login'
  const requiresEmail = mode !== 'bootstrap'
  const requiresConfirmation = mode === 'invite' || mode === 'reset'
  const requiresPassword = mode !== 'login'
  // 本机服务端版把引导码直接填好、不展示输入项：这个页面只在未初始化时出现，
  // 码由原生插件给出。拿不到码（插件异常）时回退成手填。
  const codePrefilled = mode === 'bootstrap' && (runtime.bootstrapCode ?? '').length > 0

  function changeMode(nextMode: AuthScreenMode) {
    setError('')
    setMode(nextMode)
  }

  async function submit() {
    setError('')
    if (requiresCode) {
      const expected = mode === 'bootstrap' ? 8 : 12
      if (codePointLength(code.trim()) !== expected) {
        setError(
          mode === 'bootstrap'
            ? '请输入完整的8位登录码'
            : mode === 'invite'
              ? '请输入完整的12位邀请码'
              : '请输入完整的12位重置码',
        )
        return
      }
    }
    if (requiresConfirmation && password !== confirmPassword) {
      setError('密码不一致')
      return
    }
    if (requiresPassword && (codePointLength(password) < 8 || codePointLength(password) > 128)) {
      setError('密码长度应为8～128个字符')
      return
    }
    const client = getClient()
    if (!client) return setError('服务器客户端未就绪')
    setSubmitting(true)
    try {
      const result =
        mode === 'bootstrap'
          ? await client.auth.bootstrap({ bootstrapCode: code, password })
          : mode === 'invite'
            ? await client.auth.completeInvite({ email, inviteCode: code, displayName, password })
            : mode === 'reset'
              ? await client.auth.completePasswordReset({ email, resetCode: code, password })
              : await client.auth.login({ email, password })
      // 桌面无 hash 深链，且不要动 Tauri webview 的真实 URL 历史。
      if (!isTauri()) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
      }
      await runtime.establishSession(result)
    } catch (cause) {
      const codeValue =
        cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
      if (codeValue === 'SystemAlreadyInitialized') {
        runtime.retry()
        return
      }
      if (codeValue === 'TooManyRequests') {
        // 服务端 message 已含剩余时长（单一格式化来源）；直接展示让用户知道等多久。
        setError(errorText(cause))
        return
      }
      setError(errorText(cause, actionErrorMessage(mode, codeValue)))
    } finally {
      setSubmitting(false)
    }
  }

  const titles: Record<AuthScreenMode, string> = {
    bootstrap: '设置管理员密码',
    login: '登录艺爪编程',
    invite: '注册账号',
    reset: '重置密码',
  }
  // 认领是动作（设置密码并进入），其余沿用标题当按钮文案的既有约定。
  const submitLabels: Record<AuthScreenMode, string> = {
    ...titles,
    bootstrap: '设置密码并进入',
  }

  async function switchServer() {
    if (switching) return
    setSwitching(true)
    setError('')
    try {
      await runtime.changeServer()
    } catch (cause) {
      setError(errorText(cause))
      setSwitching(false)
    }
  }

  return (
    <main className="h-full overflow-y-auto bg-background px-5 pb-[calc(var(--safe-area-bottom)+1.5rem)] pt-[calc(var(--safe-area-top)+3rem)] sm:flex sm:items-center sm:justify-center sm:py-8">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center">
          <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            {mode === 'login' ? (
              <LogIn size={28} />
            ) : mode === 'invite' ? (
              <UserPlus size={28} />
            ) : (
              <KeyRound size={28} />
            )}
          </div>
          <h1 className="text-2xl font-bold">{titles[mode]}</h1>
          {mode === 'invite' && (
            <p className="mt-2 text-sm text-muted-foreground">使用管理员提供的邀请码创建账号</p>
          )}
          {mode === 'reset' && (
            <p className="mt-2 text-sm text-muted-foreground">
              使用管理员提供的密码重置码设置新密码
            </p>
          )}
          {mode === 'bootstrap' && !codePrefilled && (
            <p className="mt-3 text-left text-sm leading-6 text-muted-foreground">
              用安装完成时显示的8位登录码。
            </p>
          )}
        </div>
        <div className="space-y-4">
          {requiresEmail && (
            <Input
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="邮箱"
              type="email"
              autoCapitalize="none"
            />
          )}
          {requiresProfile && (
            <Input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="显示名称"
            />
          )}
          {requiresCode && !codePrefilled && (
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder={
                mode === 'bootstrap' ? '8位登录码' : mode === 'invite' ? '12位邀请码' : '12位重置码'
              }
              autoCapitalize="none"
              autoCorrect="off"
            />
          )}
          <div className="relative">
            <Input
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={mode === 'invite' || mode === 'reset' ? '新密码' : '密码'}
              type={showPassword ? 'text' : 'password'}
              className="pr-12"
            />
            <button
              type="button"
              aria-label={
                showPassword
                  ? mode === 'login'
                    ? '隐藏密码'
                    : '隐藏新密码'
                  : mode === 'login'
                    ? '显示密码'
                    : '显示新密码'
              }
              onClick={() => setShowPassword((value) => !value)}
              className="absolute right-3 top-3 text-muted-foreground"
            >
              {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
          {requiresConfirmation && (
            <div className="relative">
              <Input
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                placeholder="再次输入新密码"
                type={showConfirmPassword ? 'text' : 'password'}
                className="pr-12"
              />
              <button
                type="button"
                aria-label={showConfirmPassword ? '隐藏确认密码' : '显示确认密码'}
                onClick={() => setShowConfirmPassword((value) => !value)}
                className="absolute right-3 top-3 text-muted-foreground"
              >
                {showConfirmPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button className="w-full" size="lg" disabled={submitting} onClick={() => void submit()}>
            {submitting ? '提交中…' : submitLabels[mode]}
          </Button>
        </div>
        {runtime.status !== 'bootstrap' && (
          <div className="mt-5 flex flex-wrap justify-center gap-x-5 gap-y-2 text-sm text-primary">
            {mode !== 'login' && (
              <button type="button" onClick={() => changeMode('login')}>
                返回登录
              </button>
            )}
            {mode !== 'invite' && (
              <button type="button" onClick={() => changeMode('invite')}>
                注册账号
              </button>
            )}
            {mode !== 'reset' && (
              <button type="button" onClick={() => changeMode('reset')}>
                重置密码
              </button>
            )}
          </div>
        )}
        <section
          className="mt-5 rounded-xl border border-border bg-muted/30 p-3"
          aria-labelledby="auth-current-server"
        >
          <div className="flex items-start gap-3">
            <Server className="mt-0.5 shrink-0 text-muted-foreground" size={18} />
            <div className="min-w-0 flex-1">
              <h2 id="auth-current-server" className="text-xs text-muted-foreground">
                当前服务器
              </h2>
              <p className="mt-1 break-all text-sm leading-5 text-foreground">
                {serverUrl ?? '未设置'}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={switching}
              onClick={() => {
                // 手机服务端版：服务可能正在跑、用户还没进业务，「我的 → 本机」在业务面进不去，
                // 这个按钮就是登录前唯一的本机入口（停止服务、换服务器、看日志都在本机页）。
                if (local && onOpenLocal) {
                  onOpenLocal()
                  return
                }
                void switchServer()
              }}
            >
              {switching ? '更换中…' : local && onOpenLocal ? '本机' : '更换'}
            </Button>
          </div>
        </section>
      </div>
    </main>
  )
}
