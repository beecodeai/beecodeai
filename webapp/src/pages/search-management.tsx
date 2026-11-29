import {
  AlertCircle,
  CheckCircle2,
  CircleGauge,
  Database,
  Loader2,
  RefreshCw,
  RotateCcw,
  SearchX,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PermissionDeniedPage } from '@/components/permission-denied-page'
import { ServerConfigForm } from '@/components/server-config-form'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type {
  SearchRebuildOperation,
  SearchRebuildProgress,
  SearchState,
  SearchStatusResponse,
} from '@/lib/schemas/search-api'
import { cn } from '@/lib/utils'
import { useSearchManagementStore } from '@/services/search-management-store'
import { formatDateTime } from '@/utils/time-format'

interface StatePresentation {
  label: string
  description: string
  icon: typeof CheckCircle2
  className: string
}

const statePresentation: Record<Exclude<SearchState, 'unavailable'>, StatePresentation> = {
  normal: {
    label: '正常',
    description: '搜索索引可用，数据同步正常。',
    icon: CheckCircle2,
    className: 'bg-emerald-50 text-emerald-700',
  },
  degraded: {
    label: '同步延迟',
    description: '搜索仍可使用，最近修改可能稍后出现。',
    icon: AlertCircle,
    className: 'bg-amber-50 text-amber-700',
  },
  rebuilding: {
    label: '重建中',
    description: '旧索引继续提供搜索，新索引正在生成。',
    icon: Loader2,
    className: 'bg-blue-50 text-blue-700',
  },
}

/**
 * `unavailable` 同时覆盖「没有索引」「没配置」「连接失败」；界面按现有字段拆开，
 * 避免把正常的首次启用/索引丢失显示成故障。机器契约 health.search.state 不变。
 */
function searchStatusPresentation(status: SearchStatusResponse): StatePresentation {
  if (status.state !== 'unavailable') return statePresentation[status.state]

  const { available, activeIndex, configError } = status.meilisearch
  if (configError === 'missing') {
    return {
      label: '未配置',
      description: '还没有填写搜索服务地址或访问密钥；搜索不可用，任务和事件仍可正常使用。',
      icon: AlertCircle,
      className: 'bg-amber-50 text-amber-700',
    }
  }
  if (configError === 'invalid') {
    return {
      label: '配置有误',
      description: '索引名不合法，搜索已停用；请在下方搜索配置中修正后保存。',
      icon: AlertCircle,
      className: 'bg-rose-50 text-rose-700',
    }
  }
  if (available && !activeIndex) {
    return {
      label: '索引尚未建立',
      description:
        '搜索服务已连接，但任务索引还不存在；新部署或索引被删除时会这样。请点下方「重建索引」建立索引，之后新任务会自动同步。',
      icon: Database,
      className: 'bg-muted text-foreground',
    }
  }
  return {
    label: '不可用',
    description: '无法连接搜索服务；任务和事件仍可正常使用。',
    icon: SearchX,
    className: 'bg-rose-50 text-rose-700',
  }
}

function meilisearchDetail(status: SearchStatusResponse): string {
  const { available, version, configError } = status.meilisearch
  if (configError === 'invalid') return '配置有误'
  if (configError === 'missing') return '未配置'
  if (!available) return '不可达'
  return version ?? '可用'
}

function activeIndexDetail(status: SearchStatusResponse): string {
  if (!status.meilisearch.available) return '未知'
  return status.meilisearch.activeIndex ? '已就绪' : '尚未建立'
}

function count(value: number): string {
  return new Intl.NumberFormat('zh-CN').format(value)
}

function age(timestamp: number | null): string {
  if (timestamp === null) return '无积压'
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1_000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分钟`
  return `${Math.floor(minutes / 60)} 小时`
}

function rebuildProgress(rebuild: SearchRebuildOperation): number | null {
  if (rebuild.totalTasks <= 0) return null
  return Math.min(100, Math.round((rebuild.processedTasks / rebuild.totalTasks) * 100))
}

export function SearchManagementPage() {
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const status = useSearchManagementStore((state) => state.status)
  const loading = useSearchManagementStore((state) => state.loading)
  const error = useSearchManagementStore((state) => state.error)
  const rebuilding = useSearchManagementStore((state) => state.rebuilding)
  const rebuildError = useSearchManagementStore((state) => state.rebuildError)
  const refresh = useSearchManagementStore((state) => state.refresh)
  const requestRebuild = useSearchManagementStore((state) => state.requestRebuild)
  const config = useSearchManagementStore((state) => state.config)
  const configLoading = useSearchManagementStore((state) => state.configLoading)
  const configError = useSearchManagementStore((state) => state.configError)
  const savingConfig = useSearchManagementStore((state) => state.savingConfig)
  const saveConfigError = useSearchManagementStore((state) => state.saveConfigError)
  const saveNotice = useSearchManagementStore((state) => state.saveNotice)
  const loadConfig = useSearchManagementStore((state) => state.loadConfig)
  const saveConfig = useSearchManagementStore((state) => state.saveConfig)
  const [confirmOpen, setConfirmOpen] = useState(false)

  useEffect(() => {
    if (!isSuperAdmin) return
    void refresh()
    void loadConfig()
  }, [isSuperAdmin, loadConfig, refresh])

  useEffect(() => {
    if (status?.state !== 'rebuilding') return
    const timer = window.setInterval(() => void refresh(), 2_000)
    return () => window.clearInterval(timer)
  }, [refresh, status?.state])

  if (!isSuperAdmin)
    return <PermissionDeniedPage title="搜索服务" hint="搜索服务仅超级管理员可查看" />

  const activeRebuild =
    status?.rebuild?.status === 'queued' || status?.rebuild?.status === 'running'

  function confirmRebuild() {
    setConfirmOpen(true)
  }

  function rebuild() {
    setConfirmOpen(false)
    void requestRebuild()
  }

  return (
    <PageLayout className="bg-muted/40">
      <PageHeader
        title="搜索服务"
        backButton
        rightAction={
          <Button
            variant="ghost"
            size="icon"
            aria-label="刷新搜索状态"
            onClick={() => void refresh()}
          >
            <RefreshCw size={18} className={cn(loading && 'animate-spin')} />
          </Button>
        }
      />

      <div
        className="flex-1 overflow-auto px-4 py-4"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        {!status && loading ? (
          <div className="flex min-h-[55vh] items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 size={18} className="animate-spin" />
            正在读取搜索服务状态
          </div>
        ) : !status ? (
          <div className="flex min-h-[55vh] flex-col items-center justify-center gap-3 text-center">
            <SearchX size={38} className="text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">{error ?? '无法读取搜索服务状态'}</p>
            <Button variant="outline" size="sm" onClick={() => void refresh()}>
              重试
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <StatusCard status={status} />

            {error && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
                刷新失败：{error}。下方显示上一次成功状态。
              </div>
            )}

            {isSuperAdmin && (
              <ServerConfigForm
                title="搜索配置"
                description="填写搜索服务地址、密钥和索引名称，保存后立即生效；输入框留空表示沿用服务器上的配置。"
                items={config?.items}
                hints={fieldHints}
                loading={configLoading && !config}
                loadError={configError}
                beforeFields={
                  status.meilisearch.configError ? (
                    <div className="border-t border-border bg-rose-50 px-4 py-3 text-sm text-rose-800">
                      当前生效的索引名是{' '}
                      <span className="font-mono">{status.meilisearch.indexName}</span>
                      {status.meilisearch.configError === 'invalid'
                        ? '：已配置的索引名非法，搜索已停用，请改为只含字母、数字、下划线或连字符的名称。'
                        : '：还没有可用的搜索服务地址或访问密钥，搜索不可用。'}
                    </div>
                  ) : null
                }
                saving={savingConfig}
                saveError={saveConfigError}
                notice={saveNotice}
                onSave={saveConfig}
                onReload={loadConfig}
              />
            )}

            <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
              <SectionTitle icon={Database} title="索引与同步" />
              <DetailRow label="Meilisearch" value={meilisearchDetail(status)} />
              <DetailRow label="活跃索引" value={activeIndexDetail(status)} />
              <DetailRow
                label="索引文档"
                value={
                  status.meilisearch.available
                    ? `${count(status.meilisearch.documentCount)} 篇`
                    : '—'
                }
              />
              <DetailRow label="待同步来源" value={count(status.outbox.pendingDocuments)} />
              <DetailRow label="最老积压" value={age(status.outbox.oldestPendingAt)} />
              <DetailRow label="失败来源" value={count(status.outbox.failedDocuments)} />
              {status.outbox.lastError && (
                <ErrorDetail title="最近同步错误" value={status.outbox.lastError} />
              )}
            </section>

            <section className="overflow-hidden rounded-2xl bg-background shadow-sm">
              <SectionTitle icon={CircleGauge} title="索引重建" />
              {status.rebuild ? (
                <RebuildDetails rebuild={status.rebuild} progress={status.rebuildProgress} />
              ) : (
                <p className="px-4 pb-4 text-sm text-muted-foreground">还没有重建记录。</p>
              )}
              {rebuildError && <ErrorDetail title="启动失败" value={rebuildError} />}
              <div className="border-t border-border p-4">
                <Button
                  className="w-full"
                  variant={status.rebuild?.status === 'failed' ? 'primary' : 'outline'}
                  disabled={activeRebuild || rebuilding}
                  onClick={confirmRebuild}
                >
                  {rebuilding ? (
                    <Loader2 size={16} className="mr-2 animate-spin" />
                  ) : (
                    <RotateCcw size={16} className="mr-2" />
                  )}
                  {status.rebuild?.status === 'failed'
                    ? '重试重建'
                    : activeRebuild
                      ? '正在重建'
                      : '重建索引'}
                </Button>
                <p className="mt-2 text-center text-xs leading-5 text-muted-foreground">
                  仅在首次启用、索引丢失或升级搜索结构时使用。
                </p>
              </div>
            </section>
          </div>
        )}
      </div>

      <Modal
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        variant="confirm"
        busy={rebuilding}
        title="重建搜索索引？"
        description="重建期间搜索仍可使用，但最近修改可能稍后出现。"
        footer={
          <>
            <Button variant="primary" size="lg" disabled={rebuilding} onClick={rebuild}>
              {rebuilding ? <Loader2 size={16} className="mr-2 animate-spin" /> : null}
              重建
            </Button>
            <Button variant="outline" size="lg" onClick={() => setConfirmOpen(false)}>
              取消
            </Button>
          </>
        }
      />
    </PageLayout>
  )
}

function StatusCard({ status }: { status: SearchStatusResponse }) {
  const presentation = searchStatusPresentation(status)
  const Icon = presentation.icon
  return (
    <section className={cn('flex items-start gap-3 rounded-2xl p-4', presentation.className)}>
      <Icon
        size={24}
        className={cn('mt-0.5 shrink-0', status.state === 'rebuilding' && 'animate-spin')}
      />
      <div>
        <h2 className="text-lg font-semibold">{presentation.label}</h2>
        <p className="mt-1 text-sm leading-5 opacity-80">{presentation.description}</p>
      </div>
    </section>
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

function ProgressBar({
  label,
  percentage,
  detail,
}: {
  label: string
  percentage: number
  detail: string
}) {
  return (
    <div className="border-t border-border px-4 py-3">
      <div className="mb-2 flex justify-between text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-medium tabular-nums">{percentage}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${percentage}%` }} />
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{detail}</p>
    </div>
  )
}

function RebuildDetails({
  rebuild,
  progress,
}: {
  rebuild: SearchRebuildOperation
  progress: SearchRebuildProgress | null
}) {
  const taskProgress = rebuildProgress(rebuild)
  // bulk 等待期间 Task 已全部提交，Task 进度恒 100% 且 indexedDocuments 还是 0；
  // 此时改为文档进度，避免看起来像卡死。拿不到进度时显示不定态，绝不显示 0 或假值。
  const inBulk = rebuild.status === 'running' && rebuild.phase === 'bulk'
  const bulkProgress = inBulk ? progress : null
  const label = {
    queued: '等待开始',
    running: rebuild.phase === 'switch' ? '正在切换索引' : '正在生成索引',
    succeeded: '上次重建成功',
    failed: '上次重建失败',
  }[rebuild.status]
  return (
    <div>
      <DetailRow label="状态" value={label} />
      {inBulk ? (
        bulkProgress ? (
          <div>
            <ProgressBar
              label="索引进度"
              percentage={bulkProgress.percentage}
              detail={`已索引 ${count(bulkProgress.completedDocuments)} / ${count(bulkProgress.totalDocuments)} 篇文档${
                bulkProgress.step ? ` · 当前步骤 ${bulkProgress.step}` : ''
              }`}
            />
            <p className="px-4 pb-3 text-xs text-muted-foreground">
              已提交 {count(rebuild.processedTasks)} / {count(rebuild.totalTasks)} 个索引任务
            </p>
          </div>
        ) : (
          <div className="flex items-center gap-2 border-t border-border px-4 py-3 text-sm text-muted-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在索引…
          </div>
        )
      ) : (
        taskProgress !== null && (
          <ProgressBar
            label="任务进度"
            percentage={taskProgress}
            detail={`${count(rebuild.processedTasks)} / ${count(rebuild.totalTasks)} 个任务 · ${count(rebuild.indexedDocuments)} 篇文档`}
          />
        )
      )}
      <DetailRow label="最近更新" value={formatDateTime(rebuild.updatedAt)} />
      {rebuild.lastError && <ErrorDetail title="重建错误" value={rebuild.lastError} />}
    </div>
  )
}

/** 每个配置项给用户看的一句说明：它是什么、什么时候需要改。 */
const fieldHints: Record<string, string> = {
  BEECODEAI_SERVER_MEILISEARCH_URL: '搜索服务在哪里。只有换了搜索服务才需要修改。',
  BEECODEAI_SERVER_MEILISEARCH_API_KEY: '搜索服务的访问密码，由搜索服务提供；填错会连不上。',
  BEECODEAI_SERVER_MEILISEARCH_INDEX:
    '这批数据在搜索服务里的名字。多套环境共用一个搜索服务时，请填不同的名字。',
}
