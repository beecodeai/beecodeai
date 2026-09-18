/**
 * 电脑安装面板
 *
 * 安装命令与配置码都由 Server 的 computer/installConfig 单点返回，前端只渲染：
 * Linux/macOS 用一行命令，Windows 用 Setup + 配置码，自动化 PowerShell 命令放高级折叠；
 * 第 2 步轮询 computer/status 等待上线。
 */

import { ChevronDown, Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { InstallConfigResult } from '@/lib/schemas/computers-api'
import { getClient, getServerUrl } from '@/services/agent-client'

/** 等待电脑上线的轮询间隔与放弃提示时限。 */
const WAIT_POLL_INTERVAL_MS = 3_000
const WAIT_TIMEOUT_MS = 5 * 60 * 1000

type InstallConfigState =
  | { phase: 'loading' }
  | { phase: 'ready'; result: InstallConfigResult }
  | { phase: 'error'; message: string }

function installConfigErrorMessage(error: unknown): string {
  // 原始错误可能含英文/内部术语，不上界面；以 Error 实体作为首参记录，
  // 让全局诊断拦截器走 reportError 完整保留 message 与调用栈
  console.error(error)
  return '获取安装配置失败，请稍后重试'
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

export function InstallPanel({ computerId }: { computerId: number }) {
  const { copy } = useClipboard()
  const [state, setState] = useState<InstallConfigState>({ phase: 'loading' })
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [online, setOnline] = useState(false)
  const [waitTimedOut, setWaitTimedOut] = useState(false)
  const requestGeneration = useRef(0)

  const load = useCallback(async (targetComputerId: number) => {
    const generation = ++requestGeneration.current
    setState({ phase: 'loading' })
    const client = getClient()
    if (!client) {
      if (generation === requestGeneration.current) {
        setState({ phase: 'error', message: '未连接 Server' })
      }
      return
    }
    try {
      const result = await client.computer.installConfig({ id: targetComputerId })
      if (generation === requestGeneration.current) setState({ phase: 'ready', result })
    } catch (error) {
      if (generation === requestGeneration.current) {
        setState({ phase: 'error', message: installConfigErrorMessage(error) })
      }
    }
  }, [])

  useEffect(() => {
    void load(computerId)
  }, [computerId, load])

  // 第 2 步：轮询 computer/status 直到这台电脑上线；上线后停止轮询
  useEffect(() => {
    if (online) return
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
  const downloadBase = trimTrailingSlash(getServerUrl() ?? result.serverUrl)

  if (result.buildId === null) {
    return (
      <div className="space-y-3 px-4 py-3">
        <p className="text-sm text-muted-foreground">暂无可用的安装包，请联系管理员后重试。</p>
        <Button variant="outline" size="sm" onClick={() => void load(computerId)}>
          重试
        </Button>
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
  const setupExeUrl = `${downloadBase}/dl/${buildId}/BeeCodeAI-Setup.exe`

  return (
    <div className="space-y-5 px-4 py-3">
      <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
        安装配置 24 小时内有效；重新打开页面会自动续期。
      </p>
      <ol className="space-y-5">
        <li className="space-y-4">
          <h3 className="text-sm font-medium">1. 在目标电脑上安装（安装最新版本）</h3>
          <div>
            <p className="text-sm font-medium">目标电脑是 Linux / macOS：</p>
            <p className="mt-1 mb-2 text-sm text-muted-foreground">
              复制下面的命令，在目标电脑的终端中执行。
            </p>
            <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
              {posixCommand}
            </pre>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void copy(posixCommand)}
            >
              复制命令
            </Button>
          </div>
          <div>
            <p className="text-sm font-medium">目标电脑是 Windows：</p>
            <p className="mt-1 mb-2 text-sm text-muted-foreground">
              下载 BeeCodeAI-Setup.exe，双击安装；安装完成后打开 BeeCodeAI，粘贴配置码。
            </p>
            <Button variant="outline" size="sm" asChild>
              <a href={setupExeUrl}>下载 BeeCodeAI-Setup.exe</a>
            </Button>
          </div>
          <div>
            <p className="text-sm font-medium">配置码（24 小时内有效）：</p>
            <pre className="mt-1 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
              {configCode}
            </pre>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void copy(configCode)}
            >
              复制配置码
            </Button>
          </div>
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
                className={`text-muted-foreground transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {advancedOpen && (
              <div className="border-t border-border px-3 py-2.5">
                <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
                  {windowsCommand}
                </pre>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-2"
                  onClick={() => void copy(windowsCommand)}
                >
                  复制自动化命令
                </Button>
              </div>
            )}
          </div>
        </li>
        <li className="space-y-1">
          <h3 className="text-sm font-medium">2. 等待电脑上线</h3>
          {online ? (
            <p className="text-sm text-emerald-600">电脑已上线，可以开始使用。</p>
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              正在等待电脑上线…
            </p>
          )}
          {!online && waitTimedOut && (
            <p className="text-sm text-destructive">
              长时间未上线：请确认目标电脑与 Server 在同一网络（VPN），并检查命令是否报错。
            </p>
          )}
        </li>
      </ol>
    </div>
  )
}
