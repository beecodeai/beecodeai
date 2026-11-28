import { ChevronLeft, ChevronRight, Loader2, LogIn, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { v4 as uuidv4 } from 'uuid'
import { PickerModal } from '@/components/picker-modal'
import { Badge, Button } from '@/components/ui'
import type { BuiltinModels } from '@/lib/schemas/runtime-api'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import type { ProviderConfig } from '@/services/provider-store'
import { openLinkInBrowser } from '@/utils/open-link'

export type ModelSelectValue =
  | {
      type: 'provider'
      providerId: number | null
      modelId: string | null
      builtinModel: ''
    }
  | { type: 'builtin'; providerId: null; modelId: null; builtinModel: string }

interface ModelSelectFieldProps {
  value: ModelSelectValue
  onChange: (value: ModelSelectValue) => void
  providers: ProviderConfig[]
  builtinModels: BuiltinModels | null
  runtimeType?: string
  computerId?: number | null
  onBuiltinModelsRefresh?: () => Promise<void> | void
  loading?: boolean
}

function RadioIndicator({ checked }: { checked: boolean }) {
  return (
    <div
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2',
        checked ? 'border-primary' : 'border-muted-foreground',
      )}
    >
      {checked && <div className="h-2.5 w-2.5 rounded-full bg-primary" />}
    </div>
  )
}

function OptionRow({
  selected,
  title,
  subtitle,
  onClick,
  disabled = false,
}: {
  selected: boolean
  title: string
  subtitle?: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'w-full px-4 text-left transition-colors active:scale-[0.99]',
        selected ? 'bg-accent/50' : 'active:bg-muted',
        disabled && 'opacity-60',
      )}
    >
      <div className="flex min-h-[56px] items-center gap-3 border-b border-border py-3">
        <RadioIndicator checked={selected} />
        <div className="min-w-0 flex-1">
          <div className="text-scroll text-[17px] text-foreground">{title}</div>
          {subtitle && (
            <div className="mt-0.5 truncate text-[13px] text-muted-foreground">{subtitle}</div>
          )}
        </div>
        {selected && (
          <span className="ml-2 shrink-0 text-[13px] font-medium text-primary">已选</span>
        )}
      </div>
    </button>
  )
}

export function ModelSelectField({
  value,
  onChange,
  providers,
  builtinModels,
  runtimeType,
  computerId,
  onBuiltinModelsRefresh,
  loading,
}: ModelSelectFieldProps) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'provider' | 'builtin'>(value.type)
  const [codeBuddyView, setCodeBuddyView] = useState<'models' | 'sites'>('models')
  const [authAttemptId, setAuthAttemptId] = useState<string | null>(null)
  const [authUrl, setAuthUrl] = useState('')
  const [authExpiresAt, setAuthExpiresAt] = useState(0)
  const [authError, setAuthError] = useState('')
  const [authLoading, setAuthLoading] = useState(false)
  const authAttemptRef = useRef<string | null>(null)
  const refreshBuiltinModelsRef = useRef(onBuiltinModelsRefresh)
  const showBuiltin = builtinModels?.supported ?? false
  const showCodeBuddyLogin = runtimeType === 'codebuddy' && computerId != null
  const provider =
    value.type === 'provider' ? providers.find((item) => item.id === value.providerId) : undefined
  const builtin =
    value.type === 'builtin'
      ? builtinModels?.items.find((item) => item.value === value.builtinModel)
      : undefined
  const displayText =
    value.type === 'builtin'
      ? builtin
        ? builtin.value !== '' && builtin.displayName !== builtin.value
          ? `${builtin.displayName} · ${builtin.value}`
          : builtin.displayName
        : value.builtinModel
      : provider && value.modelId && provider.models.some((model) => model.id === value.modelId)
        ? `${provider.name} · ${value.modelId}`
        : value.providerId
          ? `自配模型配置不可用（请重新选择） · ${value.modelId ?? '未指定模型 ID'}`
          : ''

  useEffect(() => {
    refreshBuiltinModelsRef.current = onBuiltinModelsRefresh
  }, [onBuiltinModelsRefresh])

  const cancelCodeBuddyAuth = useCallback(() => {
    const attemptId = authAttemptRef.current
    authAttemptRef.current = null
    setAuthAttemptId(null)
    setAuthLoading(false)
    if (!attemptId || computerId == null) return
    const client = getClient()
    if (!client) return
    void client.codebuddy.authCancel({ computerId, attemptId }).catch(() => undefined)
  }, [computerId])

  useEffect(() => cancelCodeBuddyAuth, [cancelCodeBuddyAuth])

  useEffect(() => {
    if (!authAttemptId || computerId == null) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const poll = async () => {
      if (Date.now() >= authExpiresAt) {
        authAttemptRef.current = null
        setAuthAttemptId(null)
        setAuthError('登录链接已过期，请重新登录')
        return
      }
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const result = await client.codebuddy.authStatus({
          computerId,
          attemptId: authAttemptId,
        })
        if (stopped) return
        if (result.status === 'succeeded') {
          authAttemptRef.current = null
          setAuthUrl('')
          await refreshBuiltinModelsRef.current?.()
          if (stopped) return
          setCodeBuddyView('models')
          setAuthAttemptId(null)
          return
        }
        if (result.status === 'failed' || result.status === 'expired') {
          authAttemptRef.current = null
          setAuthAttemptId(null)
          setAuthError(result.error || 'CodeBuddy 登录失败，请重试')
          return
        }
        timer = setTimeout(poll, 1_000)
      } catch (cause) {
        if (stopped) return
        authAttemptRef.current = null
        setAuthAttemptId(null)
        setAuthError(errorText(cause))
      }
    }

    timer = setTimeout(poll, 1_000)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [authAttemptId, authExpiresAt, computerId])

  async function startCodeBuddyAuth(environment: 'internal' | 'external') {
    if (computerId == null) return
    // 88–91 / iOS 15.0–15.3 没有 crypto.randomUUID（Chrome 92 / Safari 15.4 才落地），
    // core-js 也不覆盖 WebCrypto；用仓库已有的 uuid。
    const attemptId = uuidv4()
    authAttemptRef.current = attemptId
    setAuthError('')
    setAuthLoading(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接服务器')
      const result = await client.codebuddy.authStart({
        computerId,
        attemptId,
        environment,
      })
      if (authAttemptRef.current !== attemptId) return
      setAuthAttemptId(result.attemptId)
      setAuthUrl(result.authUrl)
      setAuthExpiresAt(result.expiresAt)
      await openLinkInBrowser(result.authUrl)
    } catch (cause) {
      if (authAttemptRef.current !== attemptId) return
      cancelCodeBuddyAuth()
      setAuthError(errorText(cause))
    } finally {
      if (authAttemptRef.current === attemptId) setAuthLoading(false)
    }
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
    if (nextOpen) return
    cancelCodeBuddyAuth()
    setCodeBuddyView('models')
    setAuthUrl('')
    setAuthError('')
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          void refreshBuiltinModelsRef.current?.()
          setTab(showBuiltin ? value.type : 'provider')
          setOpen(true)
        }}
        disabled={loading}
        className={cn(
          'flex w-full items-center gap-2 py-1 text-sm',
          displayText ? 'text-foreground' : 'text-muted-foreground',
          loading && 'opacity-60',
        )}
      >
        {loading ? (
          <span className="flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" />
            加载中...
          </span>
        ) : displayText ? (
          <>
            <Badge className="shrink-0 px-2 py-0.5 text-[11px] font-medium">
              {value.type === 'builtin' ? '内置' : '自配'}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-left">{displayText}</span>
          </>
        ) : (
          <span className="flex-1 text-left">选择模型</span>
        )}
        <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
      </button>
      <PickerModal
        visible={open}
        title={codeBuddyView === 'sites' ? '登录 CodeBuddy' : '选择模型'}
        onClose={() => handleOpenChange(false)}
        content={
          <div className="flex min-h-0 flex-1 flex-col">
            {codeBuddyView === 'models' && showBuiltin && (
              <div className="mx-4 mb-1 flex shrink-0 rounded-lg bg-muted p-0.5">
                <button
                  type="button"
                  onClick={() => setTab('provider')}
                  className={cn(
                    'flex-1 rounded-md py-2 text-sm font-medium',
                    tab === 'provider'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground',
                  )}
                >
                  自配模型
                </button>
                <button
                  type="button"
                  onClick={() => setTab('builtin')}
                  className={cn(
                    'flex-1 rounded-md py-2 text-sm font-medium',
                    tab === 'builtin'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground',
                  )}
                >
                  内置模型
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-auto">
              {codeBuddyView === 'sites' ? (
                <div>
                  <button
                    type="button"
                    className="flex min-h-[52px] w-full items-center gap-2 px-4 text-sm text-muted-foreground"
                    onClick={() => {
                      cancelCodeBuddyAuth()
                      setCodeBuddyView('models')
                    }}
                  >
                    <ChevronLeft size={16} />
                    返回模型列表
                  </button>
                  {authAttemptId ? (
                    <div className="flex flex-col items-center px-6 py-10 text-center">
                      <Loader2 size={24} className="mb-3 animate-spin text-primary" />
                      <p className="text-[15px] text-foreground">请在浏览器完成 CodeBuddy 登录</p>
                      <p className="mt-1 text-[13px] text-muted-foreground">
                        登录完成后模型列表会自动刷新
                      </p>
                      {authUrl && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="mt-4"
                          onClick={() => void openLinkInBrowser(authUrl)}
                        >
                          重新打开登录页面
                        </Button>
                      )}
                    </div>
                  ) : (
                    <>
                      <OptionRow
                        selected={false}
                        title="国内站"
                        subtitle="使用 CodeBuddy 国内站账号登录"
                        onClick={() => void startCodeBuddyAuth('internal')}
                        disabled={authLoading}
                      />
                      <OptionRow
                        selected={false}
                        title="国际站"
                        subtitle="使用 CodeBuddy International 账号登录"
                        onClick={() => void startCodeBuddyAuth('external')}
                        disabled={authLoading}
                      />
                    </>
                  )}
                  {authLoading && (
                    <div className="flex items-center justify-center gap-2 px-4 py-4 text-sm text-muted-foreground">
                      <Loader2 size={14} className="animate-spin" />
                      正在生成登录链接...
                    </div>
                  )}
                  {authError && (
                    <p className="px-6 py-4 text-center text-sm text-destructive">{authError}</p>
                  )}
                </div>
              ) : tab === 'provider' || !showBuiltin ? (
                providers.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                    <Plus size={24} className="mb-3 text-muted-foreground" />
                    <p className="text-[15px] text-muted-foreground">暂无兼容的自配模型</p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-4"
                      onClick={() => {
                        setOpen(false)
                        navigate('/models/create')
                      }}
                    >
                      去创建
                    </Button>
                  </div>
                ) : (
                  providers.flatMap((provider) =>
                    provider.models.map((model) => (
                      <OptionRow
                        key={`${provider.id}:${model.id}`}
                        selected={
                          value.type === 'provider' &&
                          value.providerId === provider.id &&
                          value.modelId === model.id
                        }
                        title={`${provider.name} · ${model.id}`}
                        onClick={() => {
                          onChange({
                            type: 'provider',
                            providerId: provider.id,
                            modelId: model.id,
                            builtinModel: '',
                          })
                          setOpen(false)
                        }}
                      />
                    )),
                  )
                )
              ) : (
                <div>
                  {showCodeBuddyLogin && (
                    <button
                      type="button"
                      className="flex min-h-[52px] w-full items-center justify-center gap-2 border-b border-border px-4 text-sm font-medium text-primary"
                      onClick={() => {
                        setAuthError('')
                        setCodeBuddyView('sites')
                      }}
                    >
                      <LogIn size={16} />
                      登录/切换 CodeBuddy
                    </button>
                  )}
                  {builtinModels && builtinModels.items.length > 0 ? (
                    builtinModels.items.map((item) => (
                      <OptionRow
                        key={item.value}
                        selected={value.type === 'builtin' && value.builtinModel === item.value}
                        title={item.displayName}
                        subtitle={
                          [item.displayName === item.value ? '' : item.value, item.description]
                            .filter(Boolean)
                            .join(' · ') || undefined
                        }
                        onClick={() => {
                          onChange({
                            type: 'builtin',
                            providerId: null,
                            modelId: null,
                            builtinModel: item.value,
                          })
                          setOpen(false)
                        }}
                      />
                    ))
                  ) : (
                    <div className="px-6 py-12 text-center text-[15px] text-muted-foreground">
                      {loading ? '正在加载…' : builtinModels?.emptyMessage || '暂无可用的内置模型'}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        }
      />
    </>
  )
}
