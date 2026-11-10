import { ChevronRight, CircleHelp, Eye, EyeOff, Info, Server } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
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
  AccountAlreadyExists: '该账号已存在，请直接登录',
}

/** 默认管理员的登录标识；口令提供方是 owner-provisioning。 */
const ADMIN_LOGIN_NAME = 'admin'

function actionErrorMessage(mode: AuthScreenMode, code: string): string | undefined {
  if (mode !== 'invite' && mode !== 'reset') return COMMON_ERROR_MESSAGES[code]
  const messages =
    mode === 'invite'
      ? {
          ...COMMON_ERROR_MESSAGES,
          ActionCodeInvalid: '邀请码不存在或格式错误',
          ActionEmailMismatch: '账号与邀请码不匹配，请确认邀请发给哪个账号',
          ActionAlreadyUsed: '邀请码已使用，请联系邀请人重新生成',
          ActionRevoked: '邀请码已撤销，请联系邀请人重新生成',
          ActionExpired: '邀请码已过期，请联系邀请人重新生成',
          AccountDisabled: '该账号已停用，请先在账号管理中恢复',
        }
      : {
          ...COMMON_ERROR_MESSAGES,
          ActionCodeInvalid: '重置码不存在或格式错误',
          ActionEmailMismatch: '账号与重置码不匹配，请检查账号或重置码',
          ActionAlreadyUsed: '重置码已使用',
          ActionRevoked: '重置码已撤销',
          ActionExpired: '重置码已过期',
          AccountDisabled: '该账号已停用，请先由其他用户恢复',
        }
  return messages[code as keyof typeof messages]
}

function fragmentMode(): { mode: AuthScreenMode | null; code: string; account: string } {
  const match = /^#\/(invite|password-reset)(?:\?(.*))?$/.exec(window.location.hash)
  if (!match) return { mode: null, code: '', account: '' }
  const params = new URLSearchParams(match[2] ?? '')
  return {
    mode: match[1] === 'invite' ? 'invite' : 'reset',
    code: params.get('code') ?? '',
    account: params.get('account') ?? '',
  }
}

/**
 * 验收环境登录链接参数（hash：#/login?acceptance_account=...&acceptance_password=...）。
 * 参数名带 acceptance_ 前缀，仅供本地验收环境预填，不是正式用户参数。
 */
function acceptanceLoginPrefill(): { account: string; password: string } | null {
  const match = /^#\/login(?:\?(.*))?$/.exec(window.location.hash)
  if (!match) return null
  const params = new URLSearchParams(match[1] ?? '')
  const account = params.get('acceptance_account') ?? ''
  const password = params.get('acceptance_password') ?? ''
  return account || password ? { account, password } : null
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

/** 字段名 + 控件；hint 常驻在控件下方，help 是问号展开的那一行。 */
function Field({
  label,
  hint,
  hintId,
  action,
  children,
}: {
  label: string
  hint?: string
  hintId?: string
  action?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div>
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="block text-sm font-medium">{label}</span>
        {action}
      </div>
      {children}
      {hint ? (
        <p id={hintId} className="mt-1.5 text-xs leading-5 text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  )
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
  const [account, setAccount] = useState(loginPrefill?.account ?? fragment.account)
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState(runtime.bootstrapCode ?? fragment.code)
  const [password, setPassword] = useState(loginPrefill?.password ?? '')
  const [showPassword, setShowPassword] = useState(false)
  const [showHelp, setShowHelp] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState(runtime.authMessage ?? '')
  const serverUrl = getServerUrl()

  // 认领只设密码：不再要账号与显示名，也不做二次确认（设置密码的入口只有这一处）。
  const requiresProfile = mode === 'invite'
  const requiresCode = mode !== 'login'
  const requiresAccount = mode !== 'bootstrap'
  const requiresPassword = mode !== 'login'
  // 链接带入的账号 / 码（邀请码 / 重置码）只读显示：用户能看到，但不用抄，也不能改。
  const accountFromLink = fragment.mode === mode && fragment.account.length > 0
  const codeFromLink = fragment.mode === mode && fragment.code.length > 0
  // 本机服务端版把引导码交给插件带入；这种界面完全不显示登录码。
  const codePrefilled = mode === 'bootstrap' && (runtime.bootstrapCode ?? '').length > 0
  const showCodeField = requiresCode && !codePrefilled

  async function submit() {
    setError('')
    if (requiresAccount && account.trim().length === 0) {
      setError('请输入用户名或邮箱')
      return
    }
    if (requiresCode) {
      const expected = mode === 'bootstrap' ? 8 : 12
      if (codePointLength(code.trim()) !== expected) {
        setError(
          mode === 'bootstrap'
            ? '请输入完整的 8 位登录码'
            : mode === 'invite'
              ? '请输入完整的 12 位邀请码'
              : '请输入完整的 12 位重置码',
        )
        return
      }
    }
    if (requiresPassword && (codePointLength(password) < 8 || codePointLength(password) > 128)) {
      setError('密码长度应为 8～128 个字符')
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
            ? await client.auth.completeInvite({ account, inviteCode: code, displayName, password })
            : mode === 'reset'
              ? await client.auth.completePasswordReset({ account, resetCode: code, password })
              : await client.auth.login({ account, password })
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
  // 认领是动作（设置密码并进入），登录页按钮不重复标题。
  const submitLabels: Record<AuthScreenMode, string> = {
    bootstrap: '设置密码并进入',
    login: '登录',
    invite: '注册账号',
    reset: '重置密码',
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
          <BrandMark className="mx-auto mb-4 h-auto w-12 text-brand" />
          <h1 className="text-2xl font-bold">{titles[mode]}</h1>
        </div>
        <div className="space-y-4">
          {requiresAccount && (
            <Field
              label="用户名或邮箱"
              hint={
                accountFromLink
                  ? undefined
                  : mode === 'login' && showHelp
                    ? '填管理员给的账号；默认管理员：admin。'
                    : undefined
              }
              hintId={mode === 'login' ? 'login-account-help' : undefined}
              action={
                mode === 'login' ? (
                  <button
                    type="button"
                    aria-label="登录账号说明"
                    aria-expanded={showHelp}
                    aria-controls="login-account-help"
                    onClick={() => setShowHelp((value) => !value)}
                    className="-m-3 flex size-11 items-center justify-center rounded-full text-muted-foreground"
                  >
                    <CircleHelp size={16} />
                  </button>
                ) : undefined
              }
            >
              <Input
                value={account}
                onChange={(event) => setAccount(event.target.value)}
                placeholder="填写用户名或邮箱"
                type="text"
                inputMode="email"
                autoCapitalize="none"
                autoCorrect="off"
                autoComplete="username"
                spellCheck={false}
                readOnly={accountFromLink}
                className={accountFromLink ? 'bg-muted/60' : undefined}
              />
            </Field>
          )}
          {requiresProfile && (
            <Field label="显示名称" hint="在任务、评论等处显示">
              <Input
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="填写显示名称"
              />
            </Field>
          )}
          {showCodeField && (
            <Field
              label={mode === 'bootstrap' ? '登录码' : mode === 'invite' ? '邀请码' : '重置码'}
              hint={
                mode === 'bootstrap'
                  ? '安装完成时显示的 8 位登录码。'
                  : codeFromLink
                    ? '由管理员提供，已自动带入。'
                    : '由管理员提供。'
              }
            >
              <Input
                value={code}
                onChange={(event) => setCode(event.target.value)}
                placeholder={
                  mode === 'bootstrap'
                    ? '填写 8 位登录码'
                    : mode === 'invite'
                      ? '填写 12 位邀请码'
                      : '填写 12 位重置码'
                }
                autoCapitalize="none"
                autoCorrect="off"
                readOnly={codeFromLink}
                className={codeFromLink ? 'bg-muted/60 font-mono tracking-wide' : undefined}
              />
            </Field>
          )}
          {mode === 'bootstrap' && (
            <Field label="用户名">
              <Input readOnly value={ADMIN_LOGIN_NAME} className="bg-muted/60" />
            </Field>
          )}
          <Field label={mode === 'login' ? '密码' : '新密码'}>
            <div className="relative">
              <Input
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder={mode === 'login' ? '填写登录密码' : '设置新密码'}
                type={showPassword ? 'text' : 'password'}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                className="pr-11"
              />
              <button
                type="button"
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPassword((value) => !value)}
                className="absolute right-2 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center text-muted-foreground"
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
            {requiresPassword ? (
              <p className="mt-1.5 text-xs leading-5 text-muted-foreground">8～128 个字符</p>
            ) : null}
          </Field>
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
              <button type="button" onClick={() => setMode('login')}>
                返回登录
              </button>
            )}
            {mode !== 'invite' && (
              <button type="button" onClick={() => setMode('invite')}>
                注册账号
              </button>
            )}
            {mode !== 'reset' && (
              <button type="button" onClick={() => setMode('reset')}>
                重置密码
              </button>
            )}
          </div>
        )}
        {/* 信息分组用分割线，不做卡片/边框；输入框、按钮、任务卡状态这类语义边框保留。 */}
        <div className="mt-5">
          <div className="flex items-center gap-3">
            <Server className="shrink-0 text-muted-foreground" size={18} />
            <div className="min-w-0 flex-1">
              <h2 className="text-xs text-muted-foreground">当前服务器</h2>
              <p className="mt-1 break-all text-sm leading-5 text-foreground">
                {serverUrl ?? '未设置'}
              </p>
            </div>
            <button
              type="button"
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
              className="-mr-2 flex shrink-0 items-center px-2 py-3 text-sm text-primary transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2 disabled:opacity-60"
            >
              {switching ? '更换中…' : local && onOpenLocal ? '本机' : '更换'}
            </button>
          </div>
          <div className="my-3 h-px bg-border" />
          <Link to="/about" className="flex h-12 items-center gap-3">
            <Info className="shrink-0 text-muted-foreground" size={18} />
            <span className="flex-1 text-[17px] text-foreground">关于·下载</span>
            <ChevronRight className="shrink-0 text-muted-foreground/50" size={18} />
          </Link>
        </div>
      </div>
    </main>
  )
}
