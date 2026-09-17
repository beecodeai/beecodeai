/**
 * 电脑安装面板
 *
 * 从 Server 实时获取 daemonInstallConfig + serverUrl，
 * 用最新 buildId 渲染一行安装命令（Linux/macOS 与 Windows PowerShell），
 * 并提供 Windows 安装程序与离线包静态链接；第 2 步轮询 computer/status 等待上线。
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

/** /dl/<buildId>/ 下的离线包文件名（§4.1）。 */
const OFFLINE_PACKAGES = [
  { label: 'Linux x64', file: 'beecodeai-linux-x64.tar.gz' },
  { label: 'Linux arm64', file: 'beecodeai-linux-arm64.tar.gz' },
  { label: 'macOS x64', file: 'beecodeai-macos-x64.zip' },
  { label: 'macOS arm64', file: 'beecodeai-macos-arm64.zip' },
  { label: 'Windows 安装程序', file: 'BeeCodeAI-Setup.exe' },
] as const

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

export function InstallPanel({
  computerId,
  latestBuildId,
}: {
  computerId: number
  latestBuildId: string | null
}) {
  const { copy } = useClipboard()
  const [state, setState] = useState<InstallConfigState>({ phase: 'loading' })
  const [buildId, setBuildId] = useState<string | null>(latestBuildId)
  const [offlineOpen, setOfflineOpen] = useState(false)
  const [online, setOnline] = useState(false)
  const [waitTimedOut, setWaitTimedOut] = useState(false)
  const requestGeneration = useRef(0)

  useEffect(() => setBuildId(latestBuildId), [latestBuildId])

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
        if (status.latestBuildId !== null) setBuildId(status.latestBuildId)
        if (status.online) setOnline(true)
      } catch {
        // 网络不通时保留等待态，由界面统一提示 tailnet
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
  const commandBase = trimTrailingSlash(result.serverUrl)
  const downloadBase = trimTrailingSlash(getServerUrl() ?? result.serverUrl)

  if (buildId === null) {
    return (
      <div className="space-y-3 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          暂无可用的安装包，请联系管理员上传制品后重试。
        </p>
        <Button variant="outline" size="sm" onClick={() => void load(computerId)}>
          重试
        </Button>
      </div>
    )
  }

  const posixCommand = `curl -fsSL '${commandBase}/dl/${buildId}/install.sh' -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh --server '${commandBase}' --build '${buildId}' --config '${result.daemonInstallConfig}'`
  const windowsCommand = `iwr '${commandBase}/dl/${buildId}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1; & $env:TEMP\\beecodeai-install.ps1 -Server '${commandBase}' -Build '${buildId}' -Config '${result.daemonInstallConfig}'`
  const setupExeUrl = `${downloadBase}/dl/${buildId}/BeeCodeAI-Setup.exe`

  return (
    <div className="space-y-5 px-4 py-3">
      <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
        安装配置有效 24 小时；未过期时重新打开会保持同一配置，并从本次获取起延长 24 小时。
      </p>
      <ol className="space-y-5">
        <li className="space-y-3">
          <h3 className="text-sm font-medium">1. 在这台电脑上执行安装命令（版本 {buildId}）</h3>
          <div>
            <p className="mb-2 text-sm text-muted-foreground">Linux / macOS：</p>
            <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
              {posixCommand}
            </pre>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void copy(posixCommand)}
            >
              复制安装命令
            </Button>
          </div>
          <div>
            <p className="mb-2 text-sm text-muted-foreground">Windows PowerShell：</p>
            <pre className="overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs">
              {windowsCommand}
            </pre>
            <Button
              variant="outline"
              size="sm"
              className="mt-2"
              onClick={() => void copy(windowsCommand)}
            >
              复制 Windows 安装命令
            </Button>
          </div>
          <p className="text-sm text-muted-foreground">
            也可以下载 Windows 安装程序：
            <a className="ml-1 text-primary underline" href={setupExeUrl}>
              BeeCodeAI-Setup.exe
            </a>
          </p>
          <div className="rounded-lg border border-border">
            <button
              type="button"
              aria-expanded={offlineOpen}
              className="flex w-full items-center justify-between px-3 py-2.5 text-left text-sm"
              onClick={() => setOfflineOpen((value) => !value)}
            >
              <span>离线安装</span>
              <ChevronDown
                size={16}
                className={`text-muted-foreground transition-transform ${offlineOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {offlineOpen && (
              <ul className="space-y-1 border-t border-border px-3 py-2.5">
                <li className="text-xs text-muted-foreground">
                  在这些链接里下载对应平台的安装包，按包内说明离线安装：
                </li>
                {OFFLINE_PACKAGES.map((item) => (
                  <li key={item.file}>
                    <a
                      className="text-sm text-primary underline"
                      href={`${downloadBase}/dl/${buildId}/${item.file}`}
                    >
                      {item.label}
                    </a>
                  </li>
                ))}
              </ul>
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
              长时间未上线，请确认这台电脑已加入同一 tailnet/VPN，并检查安装命令是否执行成功。
            </p>
          )}
        </li>
      </ol>
      <p className="text-xs text-muted-foreground">安装完成后，这台电脑会自动显示为在线。</p>
    </div>
  )
}
