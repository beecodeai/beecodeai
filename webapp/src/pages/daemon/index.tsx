/**
 * Daemon 管理页面
 *
 * 展示 daemon 内部状态 + 系统内存 + Session 内存 + 重启 OpenCode Server。
 */

import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  Cpu,
  Layers,
  Loader2,
  RefreshCw,
  Server,
  Terminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import type { DaemonInfo, DaemonMemory, DaemonMemorySession } from '@/lib/sdk/modules/daemon'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'

// ============================================================================
// Helpers
// ============================================================================

const GB = 1024 * 1024 * 1024
const MB = 1024 * 1024

function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= MB) return `${Math.round(bytes / MB)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${h}h ${m}m`
}

function memoryBarColor(pct: number): string {
  if (pct > 0.8) return 'bg-destructive'
  if (pct > 0.5) return 'bg-yellow-500'
  return 'bg-primary'
}

const RUNTIME_COLORS: Record<string, string> = {
  claude: 'bg-orange-500/10 text-orange-600',
  codex: 'bg-purple-500/10 text-purple-600',
  opencode: 'bg-blue-500/10 text-blue-600',
  goose: 'bg-teal-500/10 text-teal-600',
}

// ============================================================================
// DaemonPage
// ============================================================================

export function DaemonPage() {
  const navigate = useNavigate()
  const [info, setInfo] = useState<DaemonInfo | null>(null)
  const [memory, setMemory] = useState<DaemonMemory | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [restarting, setRestarting] = useState(false)
  const [showUnattributed, setShowUnattributed] = useState(false)
  const [closingSessions, setClosingSessions] = useState<Set<string>>(new Set())
  const visibleRef = useRef(true)
  const memoryIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // ── fetch info ──────────────────────────────────────────────────────

  const fetchInfo = useCallback(async () => {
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
    }
  }, [])

  // ── fetch memory ────────────────────────────────────────────────────

  const fetchMemory = useCallback(async () => {
    try {
      const client = getClient()
      if (!client) return
      setMemory(await client.daemon.memory())
    } catch {
      // memory fetch 静默失败，不影响 daemon info 展示
    }
  }, [])

  // ── init + auto-refresh ─────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false
    async function init() {
      await Promise.all([fetchInfo(), fetchMemory()])
      if (!cancelled) setLoading(false)
    }
    init()

    // 10s auto-refresh when page is visible
    const startInterval = () => {
      if (memoryIntervalRef.current) clearInterval(memoryIntervalRef.current)
      memoryIntervalRef.current = setInterval(() => {
        if (visibleRef.current) fetchMemory()
      }, 10_000)
    }
    startInterval()

    const handleVisibility = () => {
      visibleRef.current = document.visibilityState === 'visible'
      if (visibleRef.current) {
        fetchMemory()
        startInterval()
      } else if (memoryIntervalRef.current) {
        clearInterval(memoryIntervalRef.current)
        memoryIntervalRef.current = null
      }
    }
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', handleVisibility)
      if (memoryIntervalRef.current) clearInterval(memoryIntervalRef.current)
    }
  }, [fetchInfo, fetchMemory])

  // ── close session ───────────────────────────────────────────────────

  async function handleCloseSession(sessionId: string) {
    if (!window.confirm('确定要关闭此 Session？对应 Agent 会停止运行。')) return
    setClosingSessions((prev) => new Set(prev).add(sessionId))
    try {
      const client = getClient()
      if (!client) {
        toast.error('未连接 daemon')
        return
      }
      await client.session.close({ id: sessionId })
      toast.success('Session 已关闭')
      await fetchMemory()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : '关闭失败')
    } finally {
      setClosingSessions((prev) => {
        const next = new Set(prev)
        next.delete(sessionId)
        return next
      })
    }
  }

  // ── restart opencode server ─────────────────────────────────────────

  async function handleRestart() {
    if (!window.confirm('确定要重启 OpenCode Server？已有 SSE 连接会断开。')) return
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

  // ── computed values ─────────────────────────────────────────────────

  // sessions 按 workdir 展开，同 workdir 多 session 共享一份 RSS → 去重求和
  const sessionsTotalRss = memory
    ? [...new Map(memory.sessions.map((s) => [s.workdir, s.rss_bytes] as const)).values()].reduce(
        (a, b) => a + b,
        0,
      )
    : 0
  const daemonManagedTotal = memory
    ? memory.daemon.rss_bytes + sessionsTotalRss + memory.unattributed.rss_bytes
    : 0

  const maxSessionRss = memory ? Math.max(0, ...memory.sessions.map((s) => s.rss_bytes)) : 0
  const uniqueWorkdirCount = memory ? new Set(memory.sessions.map((s) => s.workdir)).size : 0

  // =====================================================================
  // Render
  // =====================================================================

  return (
    <PageLayout>
      <PageHeader title="Daemon 管理" backButton />

      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && (
          <div className="flex items-center justify-center min-h-[40vh]">
            <Loader2 size={24} className="animate-spin text-muted-foreground" />
          </div>
        )}

        {!loading && error && (
          <div className="flex flex-col items-center justify-center min-h-[40vh] gap-3 px-6">
            <p className="text-sm text-muted-foreground">{error}</p>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setLoading(true)
                void Promise.all([fetchInfo(), fetchMemory()]).finally(() => setLoading(false))
              }}
            >
              重试
            </Button>
          </div>
        )}

        {!loading && !error && (
          <div className="animate-page-enter">
            {/* ── 基本信息 ──────────────────────────────────────────── */}
            {info && (
              <>
                <div className="divide-y divide-border">
                  <InfoRow icon={Server} label="版本" value={info.version} />
                  <InfoRow icon={Cpu} label="运行时长" value={formatUptime(info.uptime)} />
                  <InfoRow icon={Terminal} label="PID" value={String(info.pid)} />
                  <InfoRow icon={Terminal} label="Node.js" value={info.nodeVersion} />
                </div>
                <div className="h-2 bg-muted" />
              </>
            )}

            {/* ── 系统内存 ──────────────────────────────────────────── */}
            {memory && (
              <>
                <div className="px-4 py-3 border-b border-border">
                  <h2 className="text-sm font-semibold text-foreground">系统内存</h2>
                </div>
                <div className="px-4 py-4">
                  <div className="h-5 bg-muted rounded-full overflow-hidden mb-2">
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        memoryBarColor(memory.system.used_bytes / memory.system.total_bytes),
                      )}
                      style={{
                        width: `${Math.min(100, (memory.system.used_bytes / memory.system.total_bytes) * 100)}%`,
                      }}
                    />
                  </div>
                  <p className="text-xs text-muted-foreground text-center">
                    已用 {formatBytes(memory.system.used_bytes)} / 共{' '}
                    {formatBytes(memory.system.total_bytes)}
                  </p>
                </div>
                <div className="divide-y divide-border">
                  <InfoRow
                    icon={Server}
                    label="Daemon 自身"
                    value={formatBytes(memory.daemon.rss_bytes)}
                  />
                  <InfoRow
                    icon={BarChart3}
                    label="管辖总量"
                    value={formatBytes(daemonManagedTotal)}
                  />
                </div>
                <div className="h-2 bg-muted" />
              </>
            )}

            {/* ── OpenCode Server ──────────────────────────────────── */}
            {info && (
              <>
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
              </>
            )}

            {/* ── Runtime ──────────────────────────────────────────── */}
            {info && (
              <>
                <div className="px-4 py-3 border-b border-border">
                  <h2 className="text-sm font-semibold text-foreground">Runtime</h2>
                </div>
                <div className="divide-y divide-border">
                  <InfoRow
                    icon={Layers}
                    label="已注册"
                    value={info.registeredRuntimes.join(', ') || '(无)'}
                  />
                  <InfoRow
                    icon={Layers}
                    label="支持"
                    value={info.supportedRuntimes?.join(', ') || ''}
                  />
                </div>
                <div className="h-2 bg-muted" />
              </>
            )}

            {/* ── Session 内存 ──────────────────────────────────────── */}
            {memory && memory.sessions.length > 0 && (
              <>
                <div className="px-4 py-3 border-b border-border">
                  <h2 className="text-sm font-semibold text-foreground">
                    Session · {uniqueWorkdirCount} 个 · {formatBytes(sessionsTotalRss)}
                  </h2>
                </div>
                <div className="divide-y divide-border">
                  {memory.sessions.map((s) => (
                    <SessionRow
                      key={s.session_id}
                      session={s}
                      baseRss={maxSessionRss || daemonManagedTotal || 1}
                      closing={closingSessions.has(s.session_id)}
                      onClose={() => handleCloseSession(s.session_id)}
                      onClick={() => navigate(`/home/tasks/${s.task_id}`)}
                    />
                  ))}
                </div>
                <div className="h-2 bg-muted" />
              </>
            )}

            {/* ── 未归属 ────────────────────────────────────────────── */}
            {memory && (
              <>
                <button
                  type="button"
                  onClick={() => setShowUnattributed(!showUnattributed)}
                  className="w-full flex items-center gap-2 px-4 py-3 border-b border-border text-left"
                >
                  {showUnattributed ? (
                    <ChevronDown size={16} className="text-muted-foreground" />
                  ) : (
                    <ChevronRight size={16} className="text-muted-foreground" />
                  )}
                  <h2 className="text-sm font-semibold text-foreground">
                    未归属 · {formatBytes(memory.unattributed.rss_bytes)}
                  </h2>
                </button>
                {showUnattributed && (
                  <div className="px-4 py-3 text-sm text-muted-foreground">
                    <p>
                      {memory.unattributed.process_count} 个进程，
                      {formatBytes(memory.unattributed.rss_bytes)}
                    </p>
                    <p className="text-xs mt-1 opacity-70">{memory.unattributed.note}</p>
                  </div>
                )}
              </>
            )}

            {/* ── Refresh ───────────────────────────────────────────── */}
            <div className="px-4 py-4">
              <Button
                variant="ghost"
                size="sm"
                className="w-full"
                onClick={() => {
                  void Promise.all([fetchInfo(), fetchMemory()])
                }}
              >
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

// ============================================================================
// InfoRow
// ============================================================================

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

// ============================================================================
// SessionRow
// ============================================================================

function SessionRow({
  session,
  baseRss,
  closing,
  onClose,
  onClick,
}: {
  session: DaemonMemorySession
  baseRss: number
  closing: boolean
  onClose: () => void
  onClick: () => void
}) {
  const pct = baseRss > 0 ? Math.min(1, session.rss_bytes / baseRss) : 0
  const label = session.task_title || session.task_id
  const agentLabel = session.agent_display_name || session.agent_id

  return (
    <div className="px-4 py-3">
      <div className="flex items-start justify-between gap-2">
        {/* clickable area navigates to task */}
        <button type="button" onClick={onClick} className="flex-1 min-w-0 text-left">
          <p className="text-[15px] text-foreground truncate font-medium">{label}</p>
          <div className="flex items-center gap-2 mt-0.5">
            <span className="text-xs text-muted-foreground">{agentLabel}</span>
            <span
              className={cn(
                'text-[10px] px-1.5 py-0.5 rounded-full font-medium',
                RUNTIME_COLORS[session.runtime_type] || 'bg-muted text-muted-foreground',
              )}
            >
              {session.runtime_type}
            </span>
          </div>
        </button>

        {/* close button */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onClose()
          }}
          disabled={closing}
          className="shrink-0 p-1.5 rounded-md hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
          title="关闭 Session"
        >
          {closing ? <Loader2 size={14} className="animate-spin" /> : <X size={14} />}
        </button>
      </div>

      {/* mini progress bar */}
      <div className="mt-2 flex items-center gap-2">
        <div className="flex-1 h-1.5 bg-muted rounded-full overflow-hidden">
          <div
            className={cn('h-full rounded-full transition-all', memoryBarColor(pct))}
            style={{ width: `${pct * 100}%` }}
          />
        </div>
        <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
          {formatBytes(session.rss_bytes)} · {session.process_count} 进程
        </span>
      </div>
    </div>
  )
}
