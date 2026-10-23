import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  DatabaseBackup,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'
import { useEffect } from 'react'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PermissionDeniedPage } from '@/components/permission-denied-page'
import { Button } from '@/components/ui'
import type { BackupRun, BackupStatus } from '@/lib/sdk/modules/server'
import { cn } from '@/lib/utils'
import { formatBytes } from '@/pages/computers/resource-format'
import { useBackupStatusStore } from '@/services/backup-status-store'
import { formatDateTime, formatTime } from '@/utils/time-format'

const TONE_STYLE = {
  ok: 'bg-emerald-50 text-emerald-700',
  info: 'bg-blue-50 text-blue-700',
  warn: 'bg-amber-50 text-amber-700',
  bad: 'bg-rose-50 text-rose-700',
  mute: 'bg-muted text-muted-foreground',
} as const

const DOT_STYLE: Record<string, string> = {
  success: 'bg-emerald-500',
  failure: 'bg-rose-500',
  skipped: 'bg-amber-500',
}

const KIND_LABEL: Record<string, string> = { backup: '备份', check: '校验', drill: '演练' }

const PHASE_LABEL: Record<string, string> = {
  preflight: '预检',
  db_dump: '导出数据库',
  attachments: '备份附件',
  gitea: '备份 Gitea',
  manifest: '生成备份清单',
  data_repo: '写入备份仓',
  data_check: '校验备份仓',
  restore: '恢复数据',
  audit: '数据审计',
  gitea_restore: '恢复 Gitea',
  smoke: '服务健康验证',
}

function kindLabel(kind: string): string {
  return KIND_LABEL[kind] ?? '备份'
}

function formatDurationText(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000))
  if (totalSeconds < 60) return totalSeconds + ' 秒'
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds === 0 ? minutes + ' 分' : minutes + ' 分 ' + seconds + ' 秒'
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? hours + ' 小时' : hours + ' 小时 ' + rest + ' 分'
}

interface CardPresentation {
  tone: keyof typeof TONE_STYLE
  label: string
  description: string
  icon: typeof CheckCircle2
}

function present(status: BackupStatus): CardPresentation {
  if (!status.available) {
    return {
      tone: 'mute',
      label: '备份状态不可用',
      description: '服务器未挂载备份状态目录，无法读取备份状态。',
      icon: DatabaseBackup,
    }
  }
  if (!status.configured) {
    return {
      tone: 'mute',
      label: '自动备份未开启',
      description: '服务器尚未启用自动备份。在企业版服务器上启用备份定时器后，这里会显示运行状态。',
      icon: DatabaseBackup,
    }
  }
  if (status.running !== null) {
    const run = status.running
    const phase = PHASE_LABEL[run.phase] ?? ''
    return {
      tone: 'info',
      label: kindLabel(run.kind) + '进行中',
      description:
        '开始于 ' +
        formatTime(Date.parse(run.startedAt)) +
        ' · 已运行 ' +
        formatDurationText(run.durationMs) +
        (phase === '' ? '' : ' · 当前：' + phase),
      icon: Loader2,
    }
  }
  if (status.interrupted !== null) {
    const run = status.interrupted
    return {
      tone: 'warn',
      label: '上次' + kindLabel(run.kind) + '未完成',
      description: '开始于 ' + formatDateTime(Date.parse(run.startedAt)) + '，未正常结束。',
      icon: AlertTriangle,
    }
  }
  if (status.alert.reason === 'failure') {
    return {
      tone: 'bad',
      label: '备份失败',
      // 标题已经是「备份失败」，描述直接用具体原因，避免重复。
      description: status.latestBackup?.errorMessage || '最近一次备份失败，请查看服务器宿主日志。',
      icon: AlertTriangle,
    }
  }
  if (status.alert.reason === 'not_run') {
    return {
      tone: 'warn',
      label: '备份未执行',
      description: status.alert.text ?? '长时间没有成功备份。',
      icon: Clock,
    }
  }
  if (status.alert.reason === 'drill_stale') {
    const lastSuccess = status.latestSuccessDrill
    return {
      tone: 'warn',
      label: '恢复演练陈旧',
      description:
        lastSuccess !== null
          ? '上次成功演练：' +
            formatDateTime(Date.parse(lastSuccess.finishedAt)) +
            '。' +
            (status.alert.text ?? '长时间没有成功恢复演练。')
          : (status.alert.text ?? '长时间没有成功恢复演练。'),
      icon: AlertTriangle,
    }
  }
  if (status.latestSuccess) {
    return {
      tone: 'ok',
      label: '备份正常',
      description: '最近一次备份成功 · ' + formatTime(Date.parse(status.latestSuccess.finishedAt)),
      icon: CheckCircle2,
    }
  }
  return {
    tone: 'info',
    label: '已开启',
    description: '自动备份已开启，还没有运行记录。',
    icon: Clock,
  }
}

export function BackupStatusPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const enabled = useBackupStatusStore((state) => state.enabled)
  const status = useBackupStatusStore((state) => state.status)
  const loading = useBackupStatusStore((state) => state.loading)
  const error = useBackupStatusStore((state) => state.error)
  const loadingMore = useBackupStatusStore((state) => state.loadingMore)
  const loadMoreError = useBackupStatusStore((state) => state.loadMoreError)
  const refresh = useBackupStatusStore((state) => state.refresh)
  const loadMore = useBackupStatusStore((state) => state.loadMore)

  useEffect(() => {
    if (!enabled) return
    void refresh()
  }, [enabled, refresh])

  if (!isSuperAdmin) {
    return <PermissionDeniedPage title="备份状态" hint="备份状态仅超级管理员可用" />
  }

  const showEnabledAt =
    status?.configured &&
    status.latestSuccess === null &&
    status.alert.reason !== 'failure' &&
    status.enabledAt !== null

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader
        title="备份状态"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="ghost"
            size="icon"
            aria-label="刷新备份状态"
            onClick={() => void refresh()}
          >
            <RefreshCw size={18} />
          </Button>
        }
      />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        {!status && loading ? (
          <div className="flex min-h-[55vh] items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={18} className="animate-spin" /> 正在读取备份状态
          </div>
        ) : !status ? (
          <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 text-center">
            <DatabaseBackup size={38} className="text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">{error ?? '无法读取备份状态'}</p>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              重试
            </Button>
          </div>
        ) : (
          <>
            <StatusCard status={status} />
            {error && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                刷新失败：{error}。下方显示上一次成功状态。
              </div>
            )}

            {showEnabledAt && (
              <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
                <SectionTitle icon={Database} title="自动备份" />
                <DetailRow
                  label="启用时间"
                  value={formatDateTime(Date.parse(status.enabledAt as string))}
                />
              </section>
            )}

            {status.latestBackup && (
              <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
                <SectionTitle icon={Database} title="最近一次备份" />
                <DetailRow label="结果" value={status.latestBackup.resultText} />
                <DetailRow
                  label="时间"
                  value={formatDateTime(Date.parse(status.latestBackup.finishedAt))}
                />
                <DetailRow
                  label="耗时"
                  value={formatDurationText(status.latestBackup.durationMs)}
                />
                {status.latestBackup.result === 'success' &&
                  (status.latestBackup.dbDumpBytes > 0 ||
                    status.latestBackup.attachmentsBytes > 0 ||
                    status.latestBackup.giteaBytes > 0) && (
                    <DetailRow
                      label="数据量"
                      value={
                        'DB ' +
                        formatBytes(status.latestBackup.dbDumpBytes) +
                        ' · 附件 ' +
                        formatBytes(status.latestBackup.attachmentsBytes) +
                        (status.latestBackup.giteaBytes > 0
                          ? ' · Gitea ' + formatBytes(status.latestBackup.giteaBytes)
                          : '')
                      }
                    />
                  )}
                {status.latestBackup.dataSnapshotId !== '' && (
                  <DetailRow label="快照" value={status.latestBackup.dataSnapshotId} />
                )}
                {status.latestBackup.result === 'failure' && (
                  <ErrorDetail
                    title={status.latestBackup.errorMessage || '备份失败'}
                    value={status.latestBackup.errorCode || 'unknown'}
                  />
                )}
              </section>
            )}

            {status.configured && (
              <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
                <SectionTitle icon={ShieldCheck} title="恢复演练" />
                {status.latestDrill ? (
                  <>
                    {status.latestDrill.result !== 'success' &&
                      status.latestSuccessDrill !== null && (
                        <DetailRow
                          label="上次成功"
                          value={formatDateTime(Date.parse(status.latestSuccessDrill.finishedAt))}
                        />
                      )}
                    <DetailRow label="结果" value={status.latestDrill.resultText} />
                    <DetailRow
                      label="时间"
                      value={formatDateTime(Date.parse(status.latestDrill.finishedAt))}
                    />
                    {status.latestDrill.recoveryDurationMs !== undefined && (
                      <DetailRow
                        label="恢复耗时 (RTO)"
                        value={formatDurationText(status.latestDrill.recoveryDurationMs)}
                      />
                    )}
                  </>
                ) : (
                  <p className="px-4 pb-4 text-sm text-muted-foreground">暂无演练记录。</p>
                )}
              </section>
            )}

            {status.history.length > 0 && (
              <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
                <SectionTitle icon={Clock} title="最近记录" />
                {status.history.map((run) => (
                  <RunRow key={run.runId + ':' + run.finishedAt} run={run} />
                ))}
                {loadMoreError && (
                  <p className="border-t border-border px-4 py-3 text-sm text-rose-600">
                    加载更多失败：{loadMoreError}
                  </p>
                )}
                {status.nextCursor !== null && (
                  <button
                    type="button"
                    className="flex w-full items-center justify-center gap-2 border-t border-border py-3 text-sm text-primary disabled:opacity-50"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                  >
                    {loadingMore && <Loader2 size={14} className="animate-spin" />}
                    加载更多
                  </button>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </PageLayout>
  )
}

function StatusCard({ status }: { status: BackupStatus }) {
  const presentation = present(status)
  const Icon = presentation.icon
  return (
    <section
      className={cn('flex items-start gap-3 rounded-2xl p-4', TONE_STYLE[presentation.tone])}
    >
      <Icon size={24} className="mt-0.5 shrink-0" />
      <div>
        <h2 className="text-lg font-semibold">{presentation.label}</h2>
        <p className="mt-1 text-sm leading-5 opacity-80">{presentation.description}</p>
      </div>
    </section>
  )
}

function RunRow({ run }: { run: BackupRun }) {
  return (
    <div className="flex items-start gap-3 border-t border-border px-4 py-3 first:border-t-0">
      <span
        className={cn(
          'mt-1.5 h-2 w-2 shrink-0 rounded-full',
          DOT_STYLE[run.result] ?? 'bg-gray-400',
        )}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm">
          <span className="font-medium">{kindLabel(run.kind)}</span>
          <span className="text-muted-foreground">{run.resultText}</span>
        </div>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {formatDateTime(Date.parse(run.finishedAt))} · {formatDurationText(run.durationMs)}
        </p>
        {run.result === 'failure' && run.errorMessage !== '' && (
          <p className="mt-1 text-xs text-rose-700">{run.errorMessage}</p>
        )}
      </div>
    </div>
  )
}

function SectionTitle({ icon: Icon, title }: { icon: typeof Database; title: string }) {
  return (
    <div className="flex items-center gap-2 px-4 pb-2 pt-4">
      <Icon size={18} className="text-muted-foreground" />
      <h2 className="font-semibold">{title}</h2>
    </div>
  )
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-4 border-t border-border px-4 py-3 text-sm first:border-t-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right font-medium tabular-nums">{value}</span>
    </div>
  )
}

function ErrorDetail({ title, value }: { title: string; value: string }) {
  return (
    <div className="border-t border-border bg-rose-50 px-4 py-3 text-sm text-rose-800">
      <p className="font-medium">{title}</p>
      <p className="mt-1 break-words font-mono text-xs leading-5">{value}</p>
    </div>
  )
}
