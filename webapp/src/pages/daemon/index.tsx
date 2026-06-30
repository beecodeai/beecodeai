/**
 * Daemon 管理页面
 *
 * 展示 daemon 内部状态 + 重启 OpenCode Server 按钮。
 */

import { Cpu, Loader2, RefreshCw, Server, Terminal } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { DaemonInfo } from '@/lib/sdk/modules/daemon'
import { getClient } from '@/services/agent-client'

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${h}h ${m}m`
}

export function DaemonPage() {
  const [info, setInfo] = useState<DaemonInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)

  const fetchInfo = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const client = getClient()
      if (!client) {
        setError('未连接 daemon')
        return
      }
      setInfo(await client.daemon.info())
    } catch (e) {
      setError(e instanceof Error ? e.message : '获取信息失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchInfo()
  }, [fetchInfo])

  async function handleRestart() {
    setRestarting(true)
    try {
      const client = getClient()
      if (!client) {
        toast.error('未连接 daemon')
        return
      }
      const result = await client.daemon.restartOpencodeServer()
      toast.success(`OpenCode Server 已重启（${result.providerCount} provider）`)
      await fetchInfo()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '重启失败')
    } finally {
      setRestarting(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="Daemon 管理" backButton />

      <div className="flex-1 overflow-auto">
        {loading && (
          <div className="flex items-center justify-center min-h-[40vh]">
            <Loader2 size={24} className="animate-spin text-muted-foreground" />
          </div>
        )}

        {!loading && error && (
          <div className="flex flex-col items-center justify-center min-h-[40vh] gap-3 px-6">
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button variant="ghost" size="sm" onClick={fetchInfo}>
              重试
            </Button>
          </div>
        )}

        {!loading && !error && info && (
          <div className="animate-page-enter">
            {/* 基本信息 */}
            <div className="divide-y divide-border">
              <InfoRow icon={Server} label="版本" value={info.version} />
              <InfoRow icon={Cpu} label="运行时长" value={formatUptime(info.uptime)} />
              <InfoRow icon={Terminal} label="PID" value={String(info.pid)} />
              <InfoRow icon={Terminal} label="Node.js" value={info.nodeVersion} />
            </div>

            <div className="h-2 bg-muted" />

            {/* OpenCode Server */}
            <div className="px-4 py-3 border-b border-border">
              <h2 className="text-sm font-semibold text-foreground">OpenCode Server</h2>
            </div>
            <div className="divide-y divide-border">
              <InfoRow
                icon={Server}
                label="状态"
                value={
                  info.openCodeServer.running
                    ? '运行中'
                    : info.openCodeServer.initialized
                      ? '已初始化（待启动）'
                      : '未初始化'
                }
              />
              {info.openCodeServer.url && (
                <InfoRow icon={Server} label="地址" value={info.openCodeServer.url} />
              )}
              <InfoRow
                icon={Server}
                label="Provider 数"
                value={String(info.openCodeServer.providerCount)}
              />
              <InfoRow
                icon={Server}
                label="OpenCode Agent 数"
                value={String(info.opencodeAgentCount)}
              />
            </div>

            {/* Restart button */}
            <div className="px-4 py-4">
              <Button
                variant="primary"
                size="sm"
                className="w-full"
                onClick={handleRestart}
                disabled={restarting}
              >
                {restarting ? (
                  <Loader2 size={16} className="animate-spin mr-1.5" />
                ) : (
                  <RefreshCw size={16} className="mr-1.5" />
                )}
                重启 OpenCode Server
              </Button>
              <p className="text-xs text-muted-foreground text-center mt-1">
                重新读取 provider 配置并重启 opencode 服务
              </p>
            </div>

            <div className="h-2 bg-muted" />

            {/* Runtimes */}
            <div className="px-4 py-3 border-b border-border">
              <h2 className="text-sm font-semibold text-foreground">Runtime</h2>
            </div>
            <div className="divide-y divide-border">
              <InfoRow
                icon={Server}
                label="已注册"
                value={info.registeredRuntimes.join(', ') || '(无)'}
              />
              <InfoRow
                icon={Server}
                label="支持"
                value={info.supportedRuntimes?.join(', ') || ''}
              />
            </div>

            <div className="h-2 bg-muted" />

            {/* 统计 */}
            <div className="px-4 py-3 border-b border-border">
              <h2 className="text-sm font-semibold text-foreground">统计</h2>
            </div>
            <div className="divide-y divide-border">
              <InfoRow icon={Server} label="Agent 总数" value={String(info.totalAgents)} />
              <InfoRow icon={Server} label="Provider 总数" value={String(info.totalProviders)} />
            </div>

            {/* Refresh */}
            <div className="px-4 py-4">
              <Button variant="ghost" size="sm" className="w-full" onClick={fetchInfo}>
                <RefreshCw size={14} className="mr-1.5" />
                刷新
              </Button>
            </div>
          </div>
        )}
      </div>
    </PageLayout>
  )
}

function InfoRow({
  icon: Icon,
  label,
  value,
}: {
  icon: React.ElementType
  label: string
  value: string
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <Icon size={18} className="text-muted-foreground shrink-0" />
      <span className="text-[15px] text-foreground/70 shrink-0">{label}</span>
      <span className="flex-1 text-[15px] text-foreground text-right truncate font-mono text-sm">
        {value}
      </span>
    </div>
  )
}
