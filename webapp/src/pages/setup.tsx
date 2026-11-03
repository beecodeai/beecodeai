import {
  ArrowLeft,
  ChevronRight,
  Eye,
  EyeOff,
  KeyRound,
  Link2,
  Loader2,
  LogIn,
  Server,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import { Button, Input } from '@/components/ui'
import { errorText, formatErrorDetail } from '@/lib/sdk'
import { ServerAddressError } from '@/services/connect-error'
import { controlPlane } from '@/services/control-plane'
import { hasLocalRuntime } from '@/services/local-runtime'
import { getServerUrl, normalizeServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

interface SetupScreenProps {
  onConnect: (url: string, email: string, password: string) => Promise<void>
  onCancel?: () => void
  /** 入口第一项的落点；默认进桌面本机控制面（/desktop）。 */
  onCreateLocal?: () => void
  /** 是否显示「仅配置电脑守护进程」这个连接方式；手机上本轮不做。 */
  showDaemonTab?: boolean
}

type Mode = 'entry' | 'connect'
type ConnectTab = 'user' | 'daemon'

export function SetupScreen({
  onConnect,
  onCancel,
  onCreateLocal,
  showDaemonTab = true,
}: SetupScreenProps) {
  const navigate = useNavigate()
  // 两种「本机控制面」：桌面走 Tauri 命令，手机走 Capacitor 插件。
  // 能力判据各自归属，不合并，否则两种平台会共用同一套页面与落点。
  const desktopCapable = isTauri()
  const localCapable = hasLocalRuntime()
  const capable = desktopCapable || localCapable
  const [mode, setMode] = useState<Mode>(capable && !onCancel ? 'entry' : 'connect')
  const [tab, setTab] = useState<ConnectTab>('user')
  const [url, setUrl] = useState(() => getServerUrl() ?? '')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [addressError, setAddressError] = useState('')
  const [visible, setVisible] = useState(false)
  const [canCreateLocal, setCanCreateLocal] = useState(false)
  const operationRef = useRef(0)

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), 50)
    return () => {
      clearTimeout(timer)
      operationRef.current++
    }
  }, [])

  // 入口第一项要用桌面端的本机服务端能力（44536）。旧版桌面端没有 local_server_status，
  // 这时不显示这一项，避免点了没有落点；命令存在但探测失败（WSL/Docker 未就绪）仍显示，
  // 由本机页说明原因。
  useEffect(() => {
    if (!capable || mode !== 'entry') return
    // 手机的本机能力由插件决定，不需要也不应该去调桌面命令。
    if (localCapable) {
      setCanCreateLocal(true)
      return
    }
    let cancelled = false
    void controlPlane
      .localServerStatus()
      .then(() => {
        if (!cancelled) setCanCreateLocal(true)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        const message = formatErrorDetail(cause)
        setCanCreateLocal(!(message.includes('local_server_status') && /not found/i.test(message)))
      })
    return () => {
      cancelled = true
    }
  }, [capable, localCapable, mode])

  function goBack() {
    operationRef.current++
    if (mode === 'connect' && capable && !onCancel) {
      setMode('entry')
      setError('')
      return
    }
    onCancel?.()
  }

  async function handleLogin() {
    const operation = ++operationRef.current
    setTesting(true)
    setError('')
    setAddressError('')
    let normalized: string
    try {
      normalized = normalizeServerUrl(url)
    } catch (cause) {
      setAddressError(errorText(cause))
      setTesting(false)
      return
    }
    try {
      await onConnect(normalized, email.trim(), password)
    } catch (cause) {
      if (operationRef.current !== operation) return
      if (cause instanceof ServerAddressError) setAddressError(errorText(cause))
      else setError(errorText(cause))
    } finally {
      if (operationRef.current === operation) setTesting(false)
    }
  }

  async function handleDaemonConfig() {
    const operation = ++operationRef.current
    setTesting(true)
    setError('')
    setAddressError('')
    try {
      await controlPlane.saveConfig(code.trim())
      if (operationRef.current !== operation) return
      navigate('/desktop')
    } catch (cause) {
      if (operationRef.current !== operation) return
      setError(errorText(cause))
    } finally {
      if (operationRef.current === operation) setTesting(false)
    }
  }

  if (mode === 'entry') {
    return (
      <main className="relative flex h-full items-center justify-center bg-background px-6">
        <div
          className={`w-full max-w-md transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
        >
          <div className="mb-8 text-center">
            <BrandMark className="mx-auto mb-5 h-auto w-14 text-brand" />
            <h1 className="text-2xl font-bold">连接艺爪编程服务器</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              所有电脑和业务数据都通过这个服务器管理
            </p>
          </div>
          <div className="overflow-hidden rounded-xl border border-border bg-background">
            {canCreateLocal ? (
              <>
                <button
                  type="button"
                  onClick={() => (onCreateLocal ? onCreateLocal() : navigate('/desktop'))}
                  className="flex w-full items-center gap-3 px-4 py-4 text-left transition-colors hover:bg-accent active:bg-accent"
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Server size={20} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-base font-medium leading-6">在本机创建服务器</span>
                    <span className="mt-0.5 block text-sm leading-5 text-muted-foreground">
                      第一次使用，没有现成的服务器。数据保存在本机。
                    </span>
                  </span>
                  <ChevronRight className="shrink-0 text-muted-foreground/50" size={18} />
                </button>
                <div className="h-px bg-border" />
              </>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setMode('connect')
                setError('')
              }}
              className="flex w-full items-center gap-3 px-4 py-4 text-left transition-colors hover:bg-accent active:bg-accent"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Link2 size={20} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-medium leading-6">连接已有服务器</span>
                <span className="mt-0.5 block text-sm leading-5 text-muted-foreground">
                  已经有服务器地址。输入地址和账号登录。
                </span>
              </span>
              <ChevronRight className="shrink-0 text-muted-foreground/50" size={18} />
            </button>
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className="relative flex h-full items-center justify-center bg-background px-6">
      {(onCancel || (capable && !onCancel)) && (
        <Button
          variant="ghost"
          size="icon"
          aria-label="返回"
          className="absolute left-3 top-[calc(var(--safe-area-top)+0.75rem)]"
          onClick={goBack}
        >
          <ArrowLeft size={20} />
        </Button>
      )}
      <div
        className={`w-full max-w-md transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
      >
        <div className="mb-7 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-primary">
            <LogIn size={28} />
          </div>
          <h1 className="text-2xl font-bold">{onCancel ? '更换服务器' : '连接已有服务器'}</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {tab === 'daemon' ? '输入配置码，只让本机连接服务器。' : '输入服务器地址，用账号登录。'}
          </p>
        </div>

        {capable && showDaemonTab && (
          <div
            className="mb-4 grid grid-cols-2 rounded-lg bg-muted p-1"
            role="tablist"
            aria-label="连接方式"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'user'}
              onClick={() => {
                setTab('user')
                setError('')
              }}
              className={
                tab === 'user'
                  ? 'h-9 rounded-md bg-background text-sm font-medium text-foreground shadow-sm'
                  : 'h-9 rounded-md text-sm text-muted-foreground'
              }
            >
              登录用户
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'daemon'}
              onClick={() => {
                setTab('daemon')
                setError('')
              }}
              className={
                tab === 'daemon'
                  ? 'h-9 rounded-md bg-background text-sm font-medium text-foreground shadow-sm'
                  : 'h-9 rounded-md text-sm text-muted-foreground'
              }
            >
              仅配置电脑守护进程
            </button>
          </div>
        )}

        {tab === 'user' ? (
          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="server-url">
                服务器地址
              </label>
              <Input
                id="server-url"
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value)
                  setAddressError('')
                }}
                placeholder="http://server.example.com:9630"
                error={addressError || undefined}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={testing}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="server-email">
                邮箱
              </label>
              <Input
                id="server-email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="you@example.com"
                autoCapitalize="none"
                autoCorrect="off"
                disabled={testing}
              />
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="server-password">
                密码
              </label>
              <div className="relative">
                <Input
                  id="server-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="密码"
                  className="pr-10"
                  disabled={testing}
                />
                <button
                  type="button"
                  aria-label={showPassword ? '隐藏密码' : '显示密码'}
                  onClick={() => setShowPassword((value) => !value)}
                  className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center text-muted-foreground"
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button
              className="w-full"
              size="lg"
              disabled={testing}
              onClick={() => void handleLogin()}
            >
              {testing ? (
                <>
                  <Loader2 className="mr-2 animate-spin" size={18} />
                  连接中…
                </>
              ) : (
                '登录'
              )}
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <label className="mb-1.5 block text-sm font-medium" htmlFor="daemon-code">
                配置码
              </label>
              <div className="relative">
                <Input
                  id="daemon-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder="beecodeai_..."
                  className="pr-10"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={testing}
                />
                <KeyRound
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                  size={18}
                />
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">配置码由服务器管理员提供。</p>
            </div>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            <Button
              className="w-full"
              size="lg"
              disabled={testing}
              onClick={() => void handleDaemonConfig()}
            >
              {testing ? (
                <>
                  <Loader2 className="mr-2 animate-spin" size={18} />
                  配置中…
                </>
              ) : (
                '连接'
              )}
            </Button>
          </div>
        )}
      </div>
    </main>
  )
}
