import { Eye, EyeOff, KeyRound, LogIn, UserPlus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button, Input } from '@/components/ui'
import type { AppState } from '@/hooks/use-app-state'
import { getClient } from '@/services/agent-client'

type AuthMode = 'bootstrap' | 'login' | 'invite' | 'reset'

const ERROR_MESSAGES: Record<string, string> = {
  AccountNotFound: '账号不存在',
  PasswordIncorrect: '密码错误',
  AccountDisabled: '账号已停用，请联系其他用户恢复',
  BootstrapCodeInvalid: 'Bootstrap Code 不正确',
  SystemAlreadyInitialized: '系统已完成初始化，请直接登录',
  ActionCodeInvalid: '邀请码或重置码不存在或格式错误',
  ActionEmailMismatch: '邮箱与邀请码或重置码不匹配，请检查邮箱和 Code',
  ActionAlreadyUsed: 'Code 已使用，请联系管理员重新生成',
  ActionRevoked: 'Code 已撤销，请联系管理员重新生成',
  ActionExpired: 'Code 已过期，请联系管理员重新生成',
  AccountAlreadyExists: '该邮箱已有账号，请直接登录',
}

function fragmentMode(): { mode: AuthMode | null; code: string } {
  const match = /^#\/(invite|password-reset)(?:\?(.*))?$/.exec(window.location.hash)
  if (!match) return { mode: null, code: '' }
  return {
    mode: match[1] === 'invite' ? 'invite' : 'reset',
    code: new URLSearchParams(match[2] ?? '').get('code') ?? '',
  }
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

export function HumanAuthScreen({ runtime }: { runtime: AppState }) {
  const fragment = useMemo(fragmentMode, [])
  const [mode, setMode] = useState<AuthMode>(
    runtime.status === 'bootstrap' ? 'bootstrap' : (fragment.mode ?? 'login'),
  )
  const [email, setEmail] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [code, setCode] = useState(fragment.code)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState(runtime.authMessage ?? '')

  const requiresProfile = mode === 'bootstrap' || mode === 'invite'
  const requiresCode = mode !== 'login'
  const requiresConfirmation = mode !== 'login'

  async function submit() {
    setError('')
    if (requiresCode) {
      const expected = mode === 'bootstrap' ? 8 : 12
      if (codePointLength(code.trim()) !== expected) {
        setError(mode === 'bootstrap' ? '请输入完整的8位 Bootstrap Code' : '请输入完整的12位 Code')
        return
      }
    }
    if (requiresConfirmation && password !== confirmPassword) {
      setError('密码不一致')
      return
    }
    if (
      requiresConfirmation &&
      (codePointLength(password) < 8 || codePointLength(password) > 128)
    ) {
      setError('密码长度应为8～128个字符')
      return
    }
    const client = getClient()
    if (!client) return setError('Server client 未就绪')
    setSubmitting(true)
    try {
      const result =
        mode === 'bootstrap'
          ? await client.auth.bootstrap({ bootstrapCode: code, email, displayName, password })
          : mode === 'invite'
            ? await client.auth.completeInvite({ email, inviteCode: code, displayName, password })
            : mode === 'reset'
              ? await client.auth.completePasswordReset({ email, resetCode: code, password })
              : await client.auth.login({ email, password })
      window.history.replaceState(null, '', window.location.pathname + window.location.search)
      await runtime.establishSession(result)
    } catch (cause) {
      const codeValue =
        cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
      setError(ERROR_MESSAGES[codeValue] ?? (cause instanceof Error ? cause.message : '操作失败'))
    } finally {
      setSubmitting(false)
    }
  }

  const titles: Record<AuthMode, string> = {
    bootstrap: '创建首位账号',
    login: '登录 BeeCodeAI',
    invite: '接受邀请',
    reset: '重置密码',
  }

  return (
    <main className="flex min-h-full items-center justify-center bg-background px-5 py-8">
      <div className="w-full max-w-md">
        <div className="mb-7 text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            {mode === 'login' ? (
              <LogIn size={30} />
            ) : mode === 'invite' ? (
              <UserPlus size={30} />
            ) : (
              <KeyRound size={30} />
            )}
          </div>
          <h1 className="text-2xl font-bold">{titles[mode]}</h1>
          {mode === 'bootstrap' && (
            <p className="mt-3 text-left text-sm leading-6 text-muted-foreground">
              请输入部署时配置的 Bootstrap Code；若部署时未配置，请在 Server 启动日志中查找{' '}
              <code>BEECODEAI_SERVER_BOOTSTRAP_CODE=XXXXXXXX</code>。Code 区分大小写。
            </p>
          )}
        </div>
        <div className="space-y-4">
          <Input
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="邮箱"
            type="email"
            autoCapitalize="none"
          />
          {requiresProfile && (
            <Input
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="显示名称"
            />
          )}
          {requiresCode && (
            <Input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              placeholder={
                mode === 'bootstrap'
                  ? '8位 Bootstrap Code'
                  : mode === 'invite'
                    ? '12位邀请码'
                    : '12位重置码'
              }
              autoCapitalize="none"
              autoCorrect="off"
            />
          )}
          <div className="relative">
            <Input
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder={mode === 'login' ? '密码' : '新密码'}
              type={showPassword ? 'text' : 'password'}
              className="pr-12"
            />
            <button
              type="button"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              onClick={() => setShowPassword((value) => !value)}
              className="absolute right-3 top-3 text-muted-foreground"
            >
              {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
          {requiresConfirmation && (
            <Input
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              placeholder="再次输入新密码"
              type={showPassword ? 'text' : 'password'}
            />
          )}
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button className="w-full" size="lg" disabled={submitting} onClick={() => void submit()}>
            {submitting ? '提交中…' : titles[mode]}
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
                使用邀请码
              </button>
            )}
            {mode !== 'reset' && (
              <button type="button" onClick={() => setMode('reset')}>
                使用重置码
              </button>
            )}
          </div>
        )}
      </div>
    </main>
  )
}
