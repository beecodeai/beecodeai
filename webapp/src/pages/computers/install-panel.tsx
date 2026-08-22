/**
 * 电脑安装 / 重新安装面板
 *
 * 从 Server 实时获取安装命令（posixCommand + serverUrl + computerId），
 * 按平台给出步骤。Windows 不再走脚本安装：双击 BeeCodeAI-Setup.exe 后
 * 在主界面填入 Server 地址与电脑 ID。
 */

import { Loader2, RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { InstallCommandResult } from '@/lib/schemas/computers-api'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

type InstallCommandState =
  | { phase: 'loading' }
  | { phase: 'ready'; result: InstallCommandResult }
  | { phase: 'error'; message: string }

function installCommandErrorMessage(error: unknown): string {
  if (isSdkError(error) && error.code === 'ComputerOffline') return '电脑离线，无法获取安装命令'
  // 原始错误可能含英文/内部术语，不上界面；经 console.error 进诊断日志保留事实
  console.error('[install-panel] install command failed:', error)
  return '获取安装命令失败，请稍后重试'
}

export function InstallPanel({ computerId }: { computerId: number }) {
  const { copy } = useClipboard()
  const [state, setState] = useState<InstallCommandState>({ phase: 'loading' })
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
      const result = await client.computer.installCommand({ id: targetComputerId })
      if (generation === requestGeneration.current) setState({ phase: 'ready', result })
    } catch (error) {
      if (generation === requestGeneration.current) {
        setState({ phase: 'error', message: installCommandErrorMessage(error) })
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
        正在获取安装命令…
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
            {result.posixCommand}
          </pre>
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => void copy(result.posixCommand)}
          >
            复制安装命令
          </Button>
        </li>
        <li>
          <h3 className="mb-1 text-sm font-medium">3. Windows：安装后填入连接信息</h3>
          <p className="text-sm text-muted-foreground">
            双击 BeeCodeAI-Setup.exe 完成安装，首次打开时把下面两项填进主界面：
          </p>
          <div className="mt-2 space-y-2">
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

/** 只读值行：label + mono 值 + 复制按钮，两行尺寸一致 */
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
