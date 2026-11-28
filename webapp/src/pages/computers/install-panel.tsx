/**
 * 电脑安装面板
 *
 * 安装命令与配置码都由 Server 的 computer/installConfig 单点返回，前端只渲染：
 * 顶部 tab 切 macOS/Linux 与 Windows（默认 macOS/Linux）——
 * POSIX 一行命令 + 主按钮「复制命令」；Windows 第 1 步下载安装程序、第 2 步粘贴配置码。
 * 高级自动化 PowerShell 命令是 Windows 专属，只在该 tab 末尾折叠。
 * 轮询 computer/status 等待上线；上线后回调父级刷新页面状态。
 */

import { ChevronDown, Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { InstallConfigResult } from '@/lib/schemas/computers-api'
import { errorText } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { hasLocalRuntime } from '@/services/local-runtime'

/** 等待电脑上线的轮询间隔与放弃提示时限。 */
const WAIT_POLL_INTERVAL_MS = 3_000
const WAIT_TIMEOUT_MS = 5 * 60 * 1000

type InstallConfigState =
  | { phase: 'loading' }
  | { phase: 'ready'; result: InstallConfigResult }
  | { phase: 'error'; message: string }

type Platform = 'posix' | 'windows'

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/** 安装系统 tab：复用仓库既有 tab 视觉（选中项底部 2px primary 下划线）。 */
function InstallTab({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick(): void
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'relative inline-flex h-11 items-center justify-center text-[16px] transition-colors',
        active ? 'font-semibold text-foreground' : 'text-muted-foreground',
      )}
    >
      <span className="relative inline-flex h-11 items-center">
        {label}
        {active && (
          <span
            aria-hidden
            className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
          />
        )}
      </span>
    </button>
  )
}

export function InstallPanel({
  computerId,
  onOnline,
}: {
  computerId: number
  /** 电脑上线时通知父级刷新状态（只在首次上线触发） */
  onOnline?(): void
}) {
  const posixClipboard = useClipboard()
  const configClipboard = useClipboard()
  const advancedClipboard = useClipboard()
  const requestActionSheet = useActionSheetStore((state) => state.request)
  const [state, setState] = useState<InstallConfigState>({ phase: 'loading' })
  const [platform, setPlatform] = useState<Platform>('posix')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [online, setOnline] = useState(false)
  const [waitTimedOut, setWaitTimedOut] = useState(false)
  const requestGeneration = useRef(0)
  const onOnlineRef = useRef(onOnline)
  onOnlineRef.current = onOnline

  const load = useCallback(async (targetComputerId: number) => {
    const generation = ++requestGeneration.current
    setState({ phase: 'loading' })
    const client = getClient()
    if (!client) {
      if (generation === requestGeneration.current) {
        setState({ phase: 'error', message: '未连接服务器' })
      }
      return
    }
    try {
      const result = await client.computer.installConfig({ id: targetComputerId })
      if (generation === requestGeneration.current) setState({ phase: 'ready', result })
    } catch (error) {
      if (generation === requestGeneration.current) {
        setState({ phase: 'error', message: errorText(error) })
      }
    }
  }, [])

  useEffect(() => {
    void load(computerId)
  }, [computerId, load])

  // 等待电脑上线：轮询 computer/status，上线后停止并通知父级刷新
  useEffect(() => {
    if (online) {
      onOnlineRef.current?.()
      return
    }
    let active = true
    const startedAt = Date.now()
    const tick = async () => {
      const client = getClient()
      if (!client) return
      try {
        const status = await client.computer.status({ id: computerId })
        if (!active) return
        if (status.online) setOnline(true)
      } catch {
        // 网络不通时保留等待态，由界面统一提示
      }
    }
    void tick()
    const timer = window.setInterval(() => {
      if (!active) return
      if (Date.now() - startedAt > WAIT_TIMEOUT_MS) {
        setWaitTimedOut(true)
        window.clearInterval(timer)
        return
      }
      void tick()
    }, WAIT_POLL_INTERVAL_MS)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [computerId, online])

  if (state.phase === 'loading') {
    return (
      <p className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
        <Loader2 size={14} className="animate-spin" />
        正在获取安装配置…
      </p>
    )
  }

  if (state.phase === 'error') {
    return (
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <p className="text-sm text-destructive">{state.message}</p>
        <Button variant="ghost" size="sm" aria-label="重试" onClick={() => void load(computerId)}>
          <RefreshCw size={14} />
        </Button>
      </div>
    )
  }

  const { result } = state
  // 用服务端算出的可达地址：主机版 localStorage 里存的是本机 127.0.0.1，复制给别人打不开。
  const downloadBase = trimTrailingSlash(result.serverUrl)

  if (result.buildId === null) {
    // 没带制品清单的构建（--without-artifacts）没有安装包：「重试」是死按钮，文案也要说清下一步。
    const local = hasLocalRuntime()
    return (
      <div className="space-y-3 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          {local
            ? '暂无可用的安装包。如果这台电脑上已经装好「艺爪编程」，用下面的配置码接入。'
            : '暂无可用的安装包，请联系管理员后重试。'}
        </p>
        {!local && (
          <Button variant="outline" size="sm" onClick={() => void load(computerId)}>
            重试
          </Button>
        )}
        <div className="space-y-2 border-t border-border pt-3">
          <p className="text-sm font-medium">配置码</p>
          <ConfigCodeBlock
            code={result.daemonInstallConfig}
            description="复制下面的配置码，粘贴到这台电脑上的「艺爪编程」里："
            copied={configClipboard.copied}
            onCopy={() => void configClipboard.copy(result.daemonInstallConfig)}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          配置码 24 小时内有效，重新打开页面会自动续期。
        </p>
      </div>
    )
  }

  if (result.installCommand === null) {
    return (
      <div className="space-y-3 px-4 py-3">
        <p className="text-sm text-destructive">
          服务端尚未完成配置，暂时无法生成安装命令；请联系管理员后重试。
        </p>
        <Button variant="outline" size="sm" onClick={() => void load(computerId)}>
          重试
        </Button>
      </div>
    )
  }

  const buildId = result.buildId
  const posixCommand = result.installCommand.posix
  const windowsCommand = result.installCommand.windows
  const configCode = result.daemonInstallConfig
  const setupExeUrl = `${downloadBase}/dl/${buildId}/beecodeai-setup-windows-x64.exe`

  return (
    <div className="space-y-4 px-4 pb-4 pt-1">
      <div
        role="tablist"
        aria-label="目标电脑系统"
        className="grid grid-cols-2 border-b border-border"
      >
        <InstallTab
          label="macOS / Linux"
          active={platform === 'posix'}
          onClick={() => setPlatform('posix')}
        />
        <InstallTab
          label="Windows"
          active={platform === 'windows'}
          onClick={() => setPlatform('windows')}
        />
      </div>

      {platform === 'posix' ? (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">
            打开电脑的「终端」，粘贴下面的命令并回车：
          </p>
          <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
            {posixCommand}
          </pre>
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            onClick={() => void posixClipboard.copy(posixCommand)}
          >
            {posixClipboard.copied ? '已复制' : '复制命令'}
          </Button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-sm font-medium">第 1 步：下载安装程序</p>
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              onClick={(event) =>
                requestActionSheet(
                  {
                    kind: 'link',
                    href: setupExeUrl,
                    label: '艺爪编程安装程序',
                    filename: `艺爪编程安装程序-${buildId}.exe`,
                    actions: ['download', 'copy-link'],
                  },
                  event.currentTarget,
                )
              }
            >
              下载艺爪编程安装程序.exe
            </Button>
            <p className="text-sm text-muted-foreground">双击安装；安装完成后打开「艺爪编程」。</p>
          </div>
          <div className="space-y-2">
            <p className="text-sm font-medium">第 2 步：粘贴配置码</p>
            <ConfigCodeBlock
              code={configCode}
              description="复制下面的配置码，粘贴到「艺爪编程」里："
              copied={configClipboard.copied}
              onCopy={() => void configClipboard.copy(configCode)}
            />
          </div>
        </div>
      )}

      <div>
        {online ? (
          <p className="text-sm text-emerald-600">电脑已上线，可以开始使用。</p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={14} className="animate-spin" />
            正在等待电脑上线…
          </p>
        )}
        {!online && waitTimedOut && (
          <p className="mt-1 text-sm text-destructive">
            长时间未上线：请确认目标电脑与服务器在同一网络（VPN），并检查命令是否报错。
          </p>
        )}
      </div>

      <p className="text-xs text-muted-foreground">
        命令和配置码 24 小时内有效，重新打开页面会自动续期。
      </p>

      {platform === 'windows' && (
        <div className="rounded-lg border border-border">
          <button
            type="button"
            aria-expanded={advancedOpen}
            className="flex w-full items-center justify-between px-3 py-2.5 text-left text-sm"
            onClick={() => setAdvancedOpen((value) => !value)}
          >
            <span>高级：自动化部署命令（PowerShell）</span>
            <ChevronDown
              size={16}
              className={cn(
                'text-muted-foreground transition-transform',
                advancedOpen && 'rotate-180',
              )}
            />
          </button>
          {advancedOpen && (
            <div className="border-t border-border px-3 py-2.5">
              <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
                {windowsCommand}
              </pre>
              <Button
                variant="outline"
                size="lg"
                className="mt-2 w-full"
                onClick={() => void advancedClipboard.copy(windowsCommand)}
              >
                {advancedClipboard.copied ? '已复制' : '复制自动化命令'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * 配置码展示块：说明 + 配置码 + 复制按钮。
 *
 * 标题（步骤名）由调用方渲染——Windows 流程用「第 2 步：粘贴配置码」，空态用「配置码」，
 * 块内不再写死标题；有效期提示也不放在这里，谁用谁在底部给一次。
 */
function ConfigCodeBlock({
  code,
  description,
  copied,
  onCopy,
}: {
  code: string
  description: string
  copied: boolean
  onCopy(): void
}) {
  return (
    <>
      <p className="text-sm text-muted-foreground">{description}</p>
      <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
        {code}
      </pre>
      <Button variant="primary" size="lg" className="w-full" onClick={onCopy}>
        {copied ? '已复制' : '复制配置码'}
      </Button>
    </>
  )
}
