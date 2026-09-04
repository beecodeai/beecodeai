/**
 * 电脑安装 / 重新安装面板
 *
 * 从 Server 实时获取 daemonInstallConfig + serverUrl + computerId，
 * 客户端只用配置码渲染平台固定命令，不编码安装配置。
 */

import { Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { InstallConfigResult } from '@/lib/schemas/computers-api'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

type InstallConfigState =
  | { phase: 'loading' }
  | { phase: 'ready'; result: InstallConfigResult }
  | { phase: 'error'; message: string }

function installConfigErrorMessage(error: unknown): string {
  if (isSdkError(error) && error.code === 'ComputerOffline') return '电脑离线，无法获取安装配置'
  // 原始错误可能含英文/内部术语，不上界面；以 Error 实体作为首参记录，
  // 让全局诊断拦截器走 reportError 完整保留 message 与调用栈
  console.error(error)
  return '获取安装配置失败，请稍后重试'
}

export function InstallPanel({ computerId }: { computerId: number }) {
  const { copy } = useClipboard()
  const [state, setState] = useState<InstallConfigState>({ phase: 'loading' })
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
  const posixCommand = `./install.sh --config ${result.daemonInstallConfig}`
  const windowsCommand = `BeeCodeAI-Setup.exe /S --config ${result.daemonInstallConfig}`
  return (
    <div className="space-y-5 px-4 py-3">
      <ol className="space-y-5">
        <li>
          <h3 className="mb-1 text-sm font-medium">1. 下载安装包</h3>
          <p className="text-sm text-muted-foreground">
            在这台电脑上下载对应平台的安装包并解压；Windows 下载 BeeCodeAI-Setup.exe 安装程序。
          </p>
        </li>
        <li>
          <h3 className="mb-1 text-sm font-medium">2. Linux / macOS：执行安装命令</h3>
          <p className="mb-2 text-sm text-muted-foreground">在解压后的目录里执行：</p>
          <pre className="overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 text-xs">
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
        </li>
        <li>
          <h3 className="mb-1 text-sm font-medium">3. Windows：安装并粘贴配置</h3>
          <p className="text-sm text-muted-foreground">
            双击 BeeCodeAI-Setup.exe；安装完成后把“安装配置”粘贴到主界面。无人值守安装可执行：
          </p>
          <pre className="mt-2 overflow-auto whitespace-pre-wrap rounded-lg bg-muted p-3 text-xs">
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
          <div className="mt-2 space-y-2">
            <CopyValueRow
              label="安装配置"
              value={result.daemonInstallConfig}
              onCopy={() => void copy(result.daemonInstallConfig)}
            />
            <CopyValueRow
              label="Server 地址"
              value={result.serverUrl}
              onCopy={() => void copy(result.serverUrl)}
            />
            <CopyValueRow
              label="电脑 ID"
              value={String(result.computerId)}
              onCopy={() => void copy(String(result.computerId))}
            />
          </div>
        </li>
        <li>
          <h3 className="mb-1 text-sm font-medium">4. 等待上线</h3>
          <p className="text-sm text-muted-foreground">安装完成后，这台电脑会自动显示为在线。</p>
        </li>
      </ol>
    </div>
  )
}

/** 只读值行：label + mono 值 + 复制按钮 */
function CopyValueRow({ label, value, onCopy }: { label: string; value: string; onCopy(): void }) {
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">{label}</p>
        <output className="block truncate font-mono text-sm" aria-label={label}>
          {value}
        </output>
      </div>
      <Button variant="outline" size="sm" onClick={onCopy}>
        复制
      </Button>
    </div>
  )
}
