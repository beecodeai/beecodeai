/**
 * 代码同步页签（仅内置 Git 代码库）
 *
 * 一个代码库 0..N 条同步目标：列表 + 添加 + 删除 + 同步全部。
 * 配置/状态以代码库服务器为真源，本组件不缓存、不返回令牌。
 */
import { ArrowUpRight, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type {
  RepoPushMirror,
  RepoPushMirrorStatus,
  RepoPushMirrorView,
} from '@/lib/schemas/repos-api'
import { errorSummary, formatErrorDetail } from '@/lib/sdk'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { formatTime } from '@/utils/time-format'
import { type RepoSyncAddDraft, RepoSyncAddSheet } from './repo-sync-add-sheet'

interface RepoSyncPanelProps {
  repoId: number
}

const SYNC_POLL_INTERVAL_MS = 3000
/** 首次轮询稍等，给后台任务启动时间。 */
const SYNC_POLL_DELAY_MS = 1000
/**
 * 前端轮询窗口与服务端后台超时解耦：服务端按目标数算（最长数分钟），
 * 客户端只等一个合理时长，过了不再死等，提示「仍在后台同步」并留给用户刷新。
 */
const SYNC_POLL_WINDOW_MS = 60_000

const STATUS_META: Record<
  RepoPushMirrorStatus,
  { label: string; dot: string; text: string; box: string }
> = {
  pending: {
    label: '等待首次同步',
    dot: 'bg-muted-foreground/40',
    text: 'text-muted-foreground',
    box: 'bg-muted',
  },
  ok: {
    label: '正常',
    dot: 'bg-emerald-500',
    text: 'text-emerald-600',
    box: '',
  },
  failed: {
    label: '同步失败',
    dot: 'bg-rose-500',
    text: 'text-rose-600',
    box: 'bg-rose-50',
  },
}

function lastAttemptText(mirror: RepoPushMirror): string {
  return mirror.lastAttemptAt === null
    ? '上次尝试 —'
    : '上次尝试 ' + formatTime(mirror.lastAttemptAt)
}

function requireRepoModule() {
  const client = getClient()
  if (!client) throw new Error('未连接服务器')
  return client.repo
}

export function RepoSyncPanel({ repoId }: RepoSyncPanelProps) {
  const [view, setView] = useState<RepoPushMirrorView | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [unknown, setUnknown] = useState(false)
  const [stalled, setStalled] = useState(false)
  const [syncBusy, setSyncBusy] = useState(false)
  const [addOpen, setAddOpen] = useState(false)
  const [addResetToken, setAddResetToken] = useState(0)
  const [addDraft, setAddDraft] = useState<RepoSyncAddDraft | null>(null)
  const [adding, setAdding] = useState(false)
  const [addError, setAddError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<RepoPushMirror | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [detailTarget, setDetailTarget] = useState<RepoPushMirror | null>(null)

  const pollActive = useRef(false)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pollDeadline = useRef(0)
  const { copy, copied } = useClipboard()

  const stopPolling = useCallback(() => {
    pollActive.current = false
    if (pollTimer.current !== null) {
      clearTimeout(pollTimer.current)
      pollTimer.current = null
    }
  }, [])

  const startPolling = useCallback(() => {
    stopPolling()
    pollActive.current = true
    pollDeadline.current = Date.now() + SYNC_POLL_WINDOW_MS
    setUnknown(false)
    setStalled(false)

    const tick = async () => {
      if (!pollActive.current) return
      try {
        const next = await requireRepoModule().pushMirrorGet({ repoId })
        if (!pollActive.current) return
        setView(next)
        if (!next.syncing) {
          stopPolling()
          return
        }
        if (Date.now() >= pollDeadline.current) {
          // 服务端后台任务仍在跑：停轮询，提示「仍在后台同步」，不谎报成功也不假装失败。
          setStalled(true)
          stopPolling()
          return
        }
        pollTimer.current = setTimeout(() => void tick(), SYNC_POLL_INTERVAL_MS)
      } catch {
        if (!pollActive.current) return
        setUnknown(true)
        stopPolling()
      }
    }

    pollTimer.current = setTimeout(() => void tick(), SYNC_POLL_DELAY_MS)
  }, [repoId, stopPolling])

  const load = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const next = await requireRepoModule().pushMirrorGet({ repoId })
      setView(next)
      setUnknown(false)
      setStalled(false)
      if (next.syncing) startPolling()
      else stopPolling()
    } catch (cause) {
      setLoadError(errorSummary(cause, '读取代码同步失败，请稍后重试'))
    } finally {
      setLoading(false)
    }
  }, [repoId, startPolling, stopPolling])

  useEffect(() => {
    setView(null)
    setUnknown(false)
    setStalled(false)
    void load()
    return stopPolling
  }, [load, stopPolling])

  async function handleSyncAll() {
    if (!view || view.mirrors.length === 0 || syncBusy) return
    setSyncBusy(true)
    setUnknown(false)
    setStalled(false)
    try {
      const result = await requireRepoModule().pushMirrorSync({ repoId })
      const active = result.started || result.queued
      setView((current) =>
        current
          ? { ...current, syncing: active, syncPending: result.queued || current.syncPending }
          : current,
      )
      if (active) startPolling()
    } catch (cause) {
      toast.error(errorSummary(cause, '同步失败，请稍后重试'))
    } finally {
      setSyncBusy(false)
    }
  }

  function openAddSheet() {
    setAddError('')
    setAddResetToken((current) => current + 1)
    setAddOpen(true)
  }

  function requestAdd(draft: RepoSyncAddDraft) {
    setAddOpen(false)
    setAddDraft(draft)
  }

  function cancelAddConfirm() {
    setAddDraft(null)
    // 取消确认回到整页 Sheet，保留已填字段。
    setAddOpen(true)
  }

  async function confirmAdd() {
    const draft = addDraft
    if (!draft || adding) return
    setAdding(true)
    setAddError('')
    try {
      const next = await requireRepoModule().pushMirrorAdd({ repoId, ...draft })
      setAddDraft(null)
      setView(next)
      setUnknown(false)
      setStalled(false)
      if (next.syncing) startPolling()
      toast.success('已添加同步目标')
    } catch (cause) {
      // 失败回到整页 Sheet，字段不清空，错误显示在表单顶部。
      setAddDraft(null)
      setAddError(errorSummary(cause, '添加代码同步失败，请检查目标和令牌'))
      setAddOpen(true)
    } finally {
      setAdding(false)
    }
  }

  async function confirmDelete() {
    const target = deleteTarget
    if (!target || deleting) return
    setDeleting(true)
    setDeleteError('')
    try {
      const next = await requireRepoModule().pushMirrorDelete({
        repoId,
        remoteName: target.remoteName,
      })
      setView(next)
      setDeleteTarget(null)
      if (next.syncing) startPolling()
      toast.success('已删除同步目标')
    } catch (cause) {
      setDeleteError(errorSummary(cause, '删除失败，该同步可能仍在推送，请重试'))
    } finally {
      setDeleting(false)
    }
  }

  const locked = view?.archived === true || view?.repoMissing === true
  const detail =
    detailTarget?.error?.detail ??
    (detailTarget?.error ? formatErrorDetail(detailTarget.error) : '')

  return (
    <div className="pb-6">
      {view?.repoMissing ? (
        <div className="mx-4 mt-4 rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-[15px] font-medium">代码同步不可用</p>
          <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
            代码库服务器上找不到这个仓库；其它页签仍可正常使用。
          </p>
        </div>
      ) : null}

      {view?.archived ? (
        <div className="mx-4 mt-4 rounded-xl bg-amber-50 px-3.5 py-3 text-[13px] leading-5 text-amber-700">
          <p className="font-medium">代码库已归档</p>
          <p>同步暂停；取消归档后恢复。</p>
        </div>
      ) : null}

      {loadError ? (
        <div className="mx-4 mt-4 rounded-2xl bg-background p-4 shadow-sm">
          <p className="text-[15px] font-medium">代码同步读取失败</p>
          <p className="mt-1 text-[13px] leading-5 text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => void load()}>
            重试
          </Button>
        </div>
      ) : null}

      {!view ? (
        loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground">
            <Loader2 size={14} className="animate-spin" />
            正在读取代码同步…
          </div>
        ) : null
      ) : view.repoMissing ? null : (
        <>
          {view.syncing || unknown || stalled ? (
            <div
              className={cn(
                'mx-4 mt-4 flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-[13px] leading-5',
                unknown || stalled ? 'bg-amber-50 text-amber-800' : 'bg-blue-50 text-blue-700',
              )}
            >
              {unknown || stalled ? (
                <>
                  <span className="min-w-0 flex-1">
                    {unknown ? '结果未知，稍后刷新。' : '仍在后台同步，稍后刷新。'}
                  </span>
                  <button
                    type="button"
                    className="shrink-0 font-medium text-primary"
                    onClick={() => void load()}
                  >
                    刷新
                  </button>
                </>
              ) : (
                <>
                  <Loader2 size={14} className="mt-0.5 shrink-0 animate-spin" />
                  <span>
                    {view.syncPending ? '当前正在同步，新目标将在本次结束后同步。' : '正在同步…'}
                  </span>
                </>
              )}
            </div>
          ) : null}

          {view.mirrors.length === 0 ? (
            <div className="mx-4 mt-6 flex flex-col items-center rounded-2xl bg-background px-4 py-10 text-center shadow-sm">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <ArrowUpRight size={24} />
              </div>
              <p className="mt-4 text-[15px] font-semibold">还没有代码同步</p>
              <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
                一个代码库可以添加多个同步目标，分别同步到不同仓库。
              </p>
              <Button
                variant="primary"
                size="lg"
                className="mt-4 w-full"
                disabled={locked}
                onClick={openAddSheet}
              >
                添加同步目标
              </Button>
              <p className="mt-3 text-[12px] leading-5 text-muted-foreground">
                代码提交后同步 · 每 2 小时兜底。多个同步目标独立同步；一个失败不影响另一个。
                「同步全部」会同步所有目标。
              </p>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 px-4 pt-4">
                <h2 className="min-w-0 flex-1 text-[15px] font-semibold">
                  {view.mirrors.length} 个同步目标
                </h2>
                <Button
                  variant="ghost"
                  size="sm"
                  className="shrink-0 px-2 text-primary"
                  disabled={syncBusy || locked}
                  onClick={() => void handleSyncAll()}
                >
                  {view.syncing && <Loader2 size={14} className="mr-1 animate-spin" />}
                  同步全部
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="shrink-0"
                  disabled={locked}
                  onClick={openAddSheet}
                >
                  添加同步目标
                </Button>
              </div>

              <div className="mt-3 space-y-3">
                {view.mirrors.map((mirror) => (
                  <MirrorCard
                    key={mirror.remoteName}
                    mirror={mirror}
                    onDelete={() => {
                      setDeleteError('')
                      setDeleteTarget(mirror)
                    }}
                    onShowDetail={() => setDetailTarget(mirror)}
                  />
                ))}
              </div>

              <p className="px-4 pt-4 text-[12px] leading-5 text-muted-foreground">
                代码提交后同步 · 每 2 小时兜底。多个同步目标独立同步；一个失败不影响另一个。
                「同步全部」会同步所有目标。
              </p>
            </>
          )}
        </>
      )}

      <RepoSyncAddSheet
        key={addResetToken}
        open={addOpen}
        serverError={addError}
        onClose={() => setAddOpen(false)}
        onRequestConfirm={requestAdd}
      />

      <Drawer
        open={addDraft !== null}
        onOpenChange={(open) => {
          if (!open && !adding) cancelAddConfirm()
        }}
      >
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>确认添加同步目标</DrawerTitle>
            <p className="mt-2 text-scroll text-[13px] text-muted-foreground">
              {addDraft?.url ?? ''}
            </p>
          </DrawerHeader>
          <ul className="px-4 text-[13px] leading-6 text-foreground">
            <li>· 目标仓现有的分支和标签会被覆盖</li>
            <li>· 目标仓多出的分支和标签会被删除</li>
            <li>· 目标仓不能有合并请求或其它内容</li>
            <li>· 目标仓必须允许强制覆盖（关闭分支保护）</li>
          </ul>
          <div className="mx-4 mt-3 rounded-lg bg-amber-50 px-3 py-2.5 text-[13px] leading-5 text-amber-800">
            <p className="font-medium">会改写目标仓的 git 数据，无法撤销</p>
            <p>确认前请再次核对目标地址。</p>
          </div>
          <DrawerFooter className="flex-row gap-2">
            <Button
              size="lg"
              className="flex-1"
              disabled={adding}
              onClick={() => void confirmAdd()}
            >
              {adding && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              覆盖确认并添加
            </Button>
            <Button
              variant="outline"
              size="lg"
              className="flex-1"
              disabled={adding}
              onClick={cancelAddConfirm}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null)
        }}
      >
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>删除这条同步目标？</DrawerTitle>
            <p className="mt-2 text-scroll text-[13px] text-muted-foreground">
              {deleteTarget?.url ?? ''}
            </p>
          </DrawerHeader>
          <p className="px-4 text-[13px] leading-6 text-muted-foreground">
            只停止这一条；同库其它同步目标不受影响。目标仓数据不删除；在途的一次同步可能完成。目标平台上的旧令牌请吊销；代码库服务器上可能仍保留旧令牌。
          </p>
          {deleteError ? (
            <div className="mx-4 mt-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
              {deleteError}
            </div>
          ) : null}
          <DrawerFooter className="flex-row gap-2">
            <Button
              variant="outline"
              size="lg"
              className="flex-1 border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              className="flex-1"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer
        open={detailTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDetailTarget(null)
        }}
      >
        <DrawerContent className="max-h-[85vh]">
          <DrawerHeader className="text-left">
            <DrawerTitle>详细错误</DrawerTitle>
          </DrawerHeader>
          <div className="min-h-0 flex-1 overflow-hidden px-4">
            <pre className="max-h-[50vh] min-h-[96px] overflow-auto rounded-lg bg-muted p-3 font-mono text-[12px] leading-5 whitespace-pre-wrap break-all select-text">
              {detail || '没有更多错误信息'}
            </pre>
          </div>
          <DrawerFooter className="flex-row gap-2">
            <Button
              variant="outline"
              size="lg"
              className="flex-1"
              onClick={() => void copy(detail)}
            >
              {copied ? '已复制' : '复制'}
            </Button>
            <Button
              variant="primary"
              size="lg"
              className="flex-1"
              onClick={() => setDetailTarget(null)}
            >
              关闭
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  )
}

function MirrorCard({
  mirror,
  onDelete,
  onShowDetail,
}: {
  mirror: RepoPushMirror
  onDelete: () => void
  onShowDetail: () => void
}) {
  const meta = STATUS_META[mirror.status]
  const failed = mirror.status === 'failed'
  const message = errorSummary(mirror.error, '代码同步失败，请检查目标仓库和访问令牌后重试。')
  return (
    <div className="mx-4 overflow-hidden rounded-2xl bg-background shadow-sm">
      <div className="px-4 pt-3.5">
        <p className="text-scroll text-[14px] leading-5 text-foreground">{mirror.url}</p>
      </div>
      <div className="flex min-w-0 items-center gap-2 px-4 py-2">
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[12px]',
            meta.box,
            meta.text,
          )}
        >
          <span className={cn('h-1.5 w-1.5 rounded-full', meta.dot)} />
          {meta.label}
        </span>
        <span className="min-w-0 text-scroll text-[12px] text-muted-foreground">
          {lastAttemptText(mirror)}
        </span>
      </div>
      {failed ? (
        <>
          <div className="mx-4 rounded-lg bg-rose-50 px-3 py-2 text-[13px] leading-5 text-rose-700">
            {message}
          </div>
          <button
            type="button"
            className="mx-4 mt-2 inline-flex py-1 text-[13px] font-medium text-primary"
            onClick={onShowDetail}
          >
            查看详细错误
          </button>
        </>
      ) : null}
      <div className="mt-2 border-t border-border px-4 py-1">
        <button
          type="button"
          className="inline-flex py-2 text-[13px] font-medium text-destructive"
          onClick={onDelete}
        >
          删除
        </button>
      </div>
    </div>
  )
}
