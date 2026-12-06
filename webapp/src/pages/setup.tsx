import {
  ArrowLeft,
  ChevronRight,
  KeyRound,
  Link2,
  Loader2,
  MessageCircle,
  Server,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { BrandMark } from '@/components/brand-mark'
import { CopyButton } from '@/components/markdown/copy-button'
import { Button, Input } from '@/components/ui'
import { errorText, formatErrorDetail } from '@/lib/sdk'
import { ServerAddressError } from '@/services/connect-error'
import { controlPlane } from '@/services/control-plane'
import { hasLocalRuntime, localRuntime } from '@/services/local-runtime'
import { getServerUrl, normalizeServerUrl } from '@/services/server-url'
import { isTauri } from '@/utils/platform'

interface SetupScreenProps {
  /** 只负责连服务器；连上之后由 init 决定进登录页还是设置管理员密码。 */
  onConnect: (url: string) => Promise<void>
  onCancel?: () => void
  /** 接入入口：直接进连接页；不传按原逻辑。 */
  initialMode?: Mode
  /** 接入入口默认停在哪个 tab；已登录只给 daemon。 */
  initialConnectTab?: ConnectTab
  /** 已登录：只配置接入器，不渲染 tab 条（不能顺手换服务器）。 */
  daemonOnly?: boolean
  /** 已登录只读账号：不是电脑 owner，拿不到安装面板里的配置码，只能向管理员索取。 */
  readOnly?: boolean
  /** 接入入口的返回：回 /desktop；和 onCancel 的「更换服务器」语义分开。 */
  onBack?: () => void
}

type Mode = 'entry' | 'connect'
type ConnectTab = 'user' | 'daemon'

export function SetupScreen({
  onConnect,
  onCancel,
  initialMode,
  initialConnectTab = 'user',
  daemonOnly = false,
  readOnly = false,
  onBack,
}: SetupScreenProps) {
  const navigate = useNavigate()
  // 两种「本机控制面」：桌面走 Tauri 命令，手机走 Capacitor 插件。
  // 能力判据各自归属，不合并，否则两种平台会共用同一套页面与落点。
  const desktopCapable = isTauri()
  const localCapable = hasLocalRuntime()
  const capable = desktopCapable || localCapable
  // 返回键只在「有上一屏」时出现：从连接失败进来（可取消），或本机版本从开始页进来。
  const [mode, setMode] = useState<Mode>(
    initialMode ?? (capable && !onCancel ? 'entry' : 'connect'),
  )
  const [tab, setTab] = useState<ConnectTab>(daemonOnly ? 'daemon' : initialConnectTab)
  const [url, setUrl] = useState(() => getServerUrl() ?? '')
  const [code, setCode] = useState('')
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [errorDetail, setErrorDetail] = useState('')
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
    if (onBack) {
      onBack()
      return
    }
    if (mode === 'connect' && capable && !onCancel) {
      setMode('entry')
      setError('')
      setErrorDetail('')
      return
    }
    onCancel?.()
  }

  async function handleConnect() {
    const operation = ++operationRef.current
    setTesting(true)
    setError('')
    setErrorDetail('')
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
      await onConnect(normalized)
    } catch (cause) {
      if (operationRef.current !== operation) return
      if (cause instanceof ServerAddressError) setAddressError(errorText(cause))
      else setError(errorText(cause))
    } finally {
      if (operationRef.current === operation) setTesting(false)
    }
  }

  // 仅配置接入器：只让这台设备接入服务器，不登录业务。
  // 手机走 Capacitor 插件（会先起 daemon-only 前台服务），电脑走 Tauri 控制面。
  async function handleDaemonConfig() {
    const operation = ++operationRef.current
    setTesting(true)
    setError('')
    setErrorDetail('')
    setAddressError('')
    try {
      if (localCapable) {
        await localRuntime.connectDaemon(code.trim())
        if (operationRef.current !== operation) return
        navigate('/local')
      } else {
        await controlPlane.saveConfig(code.trim())
        if (operationRef.current !== operation) return
        navigate('/desktop?mode=remote')
      }
    } catch (cause) {
      if (operationRef.current !== operation) return
      // 结论给中文，原始 code/message 放详情，和本机页同一口径。
      setError('接入失败。')
      setErrorDetail(errorText(cause))
    } finally {
      if (operationRef.current === operation) setTesting(false)
    }
  }

  if (mode === 'entry') {
    return (
      <main className="relative flex h-full items-start justify-center overflow-y-auto bg-background px-6 pb-10 pt-[15vh]">
        <div
          className={`w-full max-w-[520px] transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
        >
          <div className="mb-7 text-center">
            <BrandMark className="mx-auto mb-4 h-auto w-14 text-brand" />
            <h1 className="text-2xl font-bold">开始使用</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              所有电脑和业务数据都通过这个服务器管理
            </p>
          </div>
          <div className="overflow-hidden rounded-xl border border-border bg-background">
            {canCreateLocal ? (
              <>
                <button
                  type="button"
                  // 明确的本机意图：装不了时也要落到本机页看安装指引，
                  // 不能被以前保存的地址带到远程（readMode 尊重这个参数）。
                  onClick={() => navigate('/desktop?mode=local')}
                  className="flex w-full items-center gap-4 px-5 py-5 text-left transition-colors hover:bg-accent active:bg-accent"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <Server size={22} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[17px] font-medium leading-6">
                      在本机创建服务器
                    </span>
                    <span className="mt-1 block text-sm leading-[22px] text-muted-foreground">
                      第一次使用，没有现成的服务器。数据保存在本机。
                    </span>
                  </span>
                  <ChevronRight className="shrink-0 text-muted-foreground/50" size={18} />
                </button>
                <div className="mx-5 h-px bg-border" />
              </>
            ) : null}
            <button
              type="button"
              onClick={() => {
                setMode('connect')
                setError('')
              }}
              className="flex w-full items-center gap-4 px-5 py-5 text-left transition-colors hover:bg-accent active:bg-accent"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Link2 size={22} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[17px] font-medium leading-6">连接已有服务器</span>
                <span className="mt-1 block text-sm leading-[22px] text-muted-foreground">
                  已经有服务器地址，连接后登录。
                </span>
              </span>
              <ChevronRight className="shrink-0 text-muted-foreground/50" size={18} />
            </button>
          </div>
          <div className="mt-8 flex justify-center">
            <Link
              to="/help"
              className="flex items-center gap-2 text-sm text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
            >
              <MessageCircle size={18} />
              <span>遇到问题？帮助中心</span>
            </Link>
          </div>
        </div>
      </main>
    )
  }

  return (
    <main className="relative h-full overflow-y-auto bg-background px-5 pb-[calc(var(--safe-area-bottom)+1.5rem)] pt-[calc(var(--safe-area-top)+3rem)] sm:flex sm:items-center sm:justify-center sm:py-8">
      {(onBack || onCancel || (capable && !onCancel)) && (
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
        className={`mx-auto w-full max-w-md transition-all ${visible ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'}`}
      >
        <div className="mb-6 text-center">
          <BrandMark className="mx-auto mb-4 h-auto w-12 text-brand" />
          <h1 className="text-2xl font-bold">{onCancel ? '更换服务器' : '连接艺爪编程服务器'}</h1>
        </div>

        {capable && !daemonOnly && (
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
              仅配置接入器
            </button>
          </div>
        )}

        {!daemonOnly && tab === 'user' ? (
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
                placeholder="填写服务器访问地址"
                error={addressError || undefined}
                autoCapitalize="none"
                autoCorrect="off"
                disabled={testing}
              />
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
              onClick={() => void handleConnect()}
            >
              {testing ? (
                <>
                  <Loader2 className="mr-2 animate-spin" size={18} />
                  连接中…
                </>
              ) : (
                '接入'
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
              <p className="mt-1.5 text-xs text-muted-foreground">
                {readOnly
                  ? '请向管理员索取配置码。'
                  : '在服务器的「我的 → 电脑」里打开这台电脑，复制配置码。'}
              </p>
            </div>
            {error && (
              <div role="alert" className="space-y-2">
                <p className="text-sm text-destructive">{error}</p>
                {errorDetail ? (
                  <div className="rounded-lg bg-muted p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">错误详情</span>
                      <CopyButton text={errorDetail} />
                    </div>
                    <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs leading-5 text-muted-foreground">
                      {errorDetail}
                    </pre>
                  </div>
                ) : null}
              </div>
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
                '接入'
              )}
            </Button>
          </div>
        )}
        <div className="mt-8 flex justify-center">
          <Link
            to="/help"
            className="flex items-center gap-2 text-sm text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
          >
            <MessageCircle size={18} />
            <span>遇到问题？帮助中心</span>
          </Link>
        </div>
      </div>
    </main>
  )
}
