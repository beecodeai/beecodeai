/**
 * 记忆详情 — /memories/:id，按 entry.kind 渲染 quote / reinforce / forgot 三形态。
 *
 * quote / reinforce 可删除（Drawer 确认，软删除，成功后返回上一页）；
 * 已删且已生效的记录可恢复；父条不可用时只显示原因、不给恢复按钮。
 * forgot 是撤回留痕，不显示删除 / 恢复。
 * 删除 / 恢复可见性由入口上下文决定（列表传入 state.canManage），
 * 未知上下文（如 mention 直达）默认只读；服务端仍做兜底校验。
 */
import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { MemoryChild, MemoryGetResult, MemorySource } from '@/lib/schemas/memories-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useUserStore } from '@/services/user-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { memoryErrorMessage } from './error-message'
import {
  formatMemoryRelativeTime,
  MemoryCard,
  MemorySectionTitle,
  MemoryStatusBadge,
} from './presentation'

function summarize(text: string, max = 24): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}

function BodyCard({
  header,
  content,
  exposition,
}: {
  header?: ReactNode
  content: string
  exposition: string
}) {
  return (
    <MemoryCard>
      {header && <div className="mb-2 flex flex-wrap items-center gap-2">{header}</div>}
      <p className="whitespace-pre-wrap break-words text-[17px] font-medium leading-[27px] text-foreground">
        {content}
      </p>
      {exposition.trim() && (
        <div className="mt-3">
          <MemorySectionTitle>理论内涵</MemorySectionTitle>
          <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-6 text-foreground">
            {exposition}
          </p>
        </div>
      )}
    </MemoryCard>
  )
}

function BackgroundCard({ background }: { background: string }) {
  if (!background.trim()) return null
  return (
    <MemoryCard>
      <MemorySectionTitle>历史背景</MemorySectionTitle>
      <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-6 text-foreground">
        {background}
      </p>
    </MemoryCard>
  )
}

function SourceCard({ source }: { source: MemorySource }) {
  const navigate = useNavigate()
  const users = useUserStore((state) => state.users)
  const proposer =
    source.userId === null
      ? '未知用户'
      : (users.find((user) => user.id === source.userId)?.displayName ?? `用户 #${source.userId}`)
  return (
    <MemoryCard>
      <MemorySectionTitle>来源</MemorySectionTitle>
      <blockquote className="mt-2 whitespace-pre-wrap break-words border-l-[3px] border-border pl-3 text-[15px] leading-6 text-muted-foreground">
        {source.text}
      </blockquote>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{proposer}</span>
        <span>{formatMemoryRelativeTime(source.createdAt)}</span>
        <button
          type="button"
          className="text-primary"
          onClick={() => navigate(`/home/tasks/${source.taskId}`)}
        >
          {source.taskTitle ?? `任务 #${source.taskId}`}
        </button>
      </div>
    </MemoryCard>
  )
}

function NavCard({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-2 rounded-xl border border-border bg-background px-3.5 py-3 text-left active:bg-muted/50"
    >
      <span className="min-w-0 flex-1 text-scroll text-[15px] font-medium text-foreground">
        {label}
      </span>
      <ChevronRight size={18} className="shrink-0 text-muted-foreground/60" />
    </button>
  )
}

/** 删除说明卡：只在已删 / 父条不可用时显示。 */
function DeletedNotice({ title, description }: { title: string; description?: string }) {
  return (
    <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-3.5">
      <p className="text-[15px] font-semibold text-destructive">{title}</p>
      {description !== undefined && (
        <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{description}</p>
      )}
    </div>
  )
}

function ChildRow({
  child,
  canDelete,
  deleted,
}: {
  child: MemoryChild
  canDelete: boolean
  deleted?: boolean
}) {
  const navigate = useNavigate()
  return (
    <button
      type="button"
      onClick={() => navigate(`/memories/${child.id}`, { state: { canManage: canDelete } })}
      className="flex w-full items-start gap-2 px-3.5 py-3 text-left active:bg-muted/50"
    >
      <span className="min-w-0 flex-1">
        <span className="block whitespace-pre-wrap break-words text-[15px] font-medium leading-6 text-foreground">
          {child.content}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          {deleted ? (
            <span className="inline-flex items-center rounded-full bg-muted px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
              已删除
            </span>
          ) : (
            <MemoryStatusBadge status={child.status} kind={child.kind} />
          )}
          <span>{`来自 ${child.sourceTaskTitle ?? `任务 #${child.sourceTaskId}`}`}</span>
          <span>{formatMemoryRelativeTime(child.createdAt)}</span>
        </span>
      </span>
      <ChevronRight size={18} className="mt-0.5 shrink-0 text-muted-foreground/50" />
    </button>
  )
}

function ChildListCard({
  title,
  rows,
  canDelete,
  deleted,
}: {
  title: string
  rows: MemoryChild[]
  canDelete: boolean
  deleted?: boolean
}) {
  if (rows.length === 0) return null
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-background">
      <div className="border-b border-border px-3.5 py-3">
        <MemorySectionTitle>{title}</MemorySectionTitle>
      </div>
      <div className="divide-y divide-[#f1f2f4]">
        {rows.map((child) => (
          <ChildRow key={child.id} child={child} canDelete={canDelete} deleted={deleted} />
        ))}
      </div>
    </section>
  )
}

export function MemoryDetailPage() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const location = useLocation()
  const [result, setResult] = useState<MemoryGetResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [restoring, setRestoring] = useState(false)

  const contextCanManage =
    (location.state as { canManage?: boolean } | null | undefined)?.canManage ?? false

  const load = useCallback(async () => {
    if (id === undefined) {
      setResult(null)
      setError('记忆不存在')
      setLoading(false)
      return
    }
    const client = getClient()
    if (!client) {
      setResult(null)
      setError('未连接服务器')
      setLoading(false)
      return
    }
    setLoading(true)
    setError('')
    try {
      setResult(await client.memory.get(id))
    } catch (cause) {
      setResult(null)
      setError(
        isSdkError(cause) && cause.code === 'ObjectNotFound'
          ? errorText(cause, '记忆不存在或已删除')
          : errorText(cause),
      )
    } finally {
      setLoading(false)
    }
  }, [id])

  useEffect(() => void load(), [load])

  async function confirmDelete() {
    const client = getClient()
    if (!client || !result) return
    setDeleting(true)
    try {
      await client.memory.delete(result.entry.id)
      toast.success('已删除')
      navigate(-1)
    } catch (cause) {
      toast.error(memoryErrorMessage(cause))
      setDeleting(false)
      setConfirmOpen(false)
    }
  }

  async function confirmRestore() {
    const client = getClient()
    if (!client || !result) return
    setRestoring(true)
    try {
      await client.memory.restore(result.entry.id)
      toast.success('已恢复')
      await load()
    } catch (cause) {
      toast.error(memoryErrorMessage(cause, 'restore'))
    } finally {
      setRestoring(false)
    }
  }

  const entry = result?.entry
  const title =
    entry?.kind === 'reinforce' ? '强化记录' : entry?.kind === 'forgot' ? '遗忘记录' : '记忆'
  const parentUnavailable =
    entry !== undefined &&
    entry.kind === 'reinforce' &&
    (entry.deletedReason === 'parent-deleted' || entry.deletedReason === 'parent-forgotten')
  const canRestore =
    contextCanManage &&
    entry !== undefined &&
    !parentUnavailable &&
    (entry.deletedReason === 'evicted' || entry.deletedReason === 'manual')
  const deleted = entry !== undefined && entry.deletedAt !== null
  const canDeleteRecord = contextCanManage
  const reinforceChildren = result?.children.filter((child) => child.kind === 'reinforce') ?? []
  const activeReinforces = reinforceChildren.filter((child) => child.status === 'active')
  const draftReinforces = reinforceChildren.filter((child) => child.status === 'draft')
  const forgotChildren = result?.children.filter((child) => child.kind === 'forgot') ?? []
  const deletedReinforces = result?.deletedChildren ?? []
  const parentRefLabel = result?.parent
    ? `所属记忆「${summarize(result.parent.content)}」`
    : undefined
  const reinforceLabel = result?.parent
    ? `强化了「${summarize(result.parent.content)}」`
    : '强化记录'
  const deleteDescription =
    entry?.kind === 'reinforce'
      ? entry.status === 'active'
        ? '删除后这条强化不再生效；若它是这条记忆唯一的强化，记忆会回到「未验证」。可以在所属记忆的「已删除的强化」里恢复。'
        : '删除后这条强化不再生效；若它是这条记忆唯一的强化，记忆会回到「未验证」。'
      : entry?.status === 'unverified' || entry?.status === 'verified'
        ? '删除后这条记忆将不再生效，可以在「已删除」里恢复。'
        : '删除后这条记忆将不再生效。'

  return (
    <PageLayout>
      <PageHeader title={title} backButton />
      <div
        className="flex-1 overflow-auto bg-[#f4f5f7]"
        style={{ paddingBottom: 'var(--safe-area-bottom)' }}
      >
        <div className="space-y-3 px-4 py-4">
          {loading ? (
            [0, 1, 2].map((index) => (
              <div
                key={index}
                className="h-24 animate-pulse rounded-xl border border-border bg-background"
              />
            ))
          ) : error || !entry || !result ? (
            <div className="flex min-h-[50vh] flex-col items-center justify-center gap-4 px-6 text-center">
              <p className="text-sm text-muted-foreground">{error || '记忆不存在或已删除'}</p>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                重试
              </Button>
            </div>
          ) : parentUnavailable ? (
            <>
              {result.parent && (
                <NavCard
                  label={parentRefLabel ?? '所属记忆'}
                  onClick={() =>
                    result.parent &&
                    navigate(`/memories/${result.parent.id}`, {
                      state: { canManage: canDeleteRecord },
                    })
                  }
                />
              )}
              <BodyCard
                header={<MemoryStatusBadge status={entry.status} kind={entry.kind} />}
                content={entry.content}
                exposition={entry.exposition}
              />
              <BackgroundCard background={entry.background} />
              <SourceCard source={result.source} />
              <DeletedNotice
                title={
                  entry.deletedReason === 'parent-forgotten' ? '所属记忆已被遗忘' : '所属记忆已删除'
                }
                description={
                  entry.deletedReason === 'parent-forgotten'
                    ? '这条强化无法恢复。'
                    : entry.selfDeleted
                      ? '先恢复所属记忆，再恢复这条强化。'
                      : '恢复所属记忆后，这条强化会一起回来。'
                }
              />
            </>
          ) : deleted ? (
            entry.deletedReason === 'evicted' || entry.deletedReason === 'manual' ? (
              <>
                {entry.kind === 'reinforce' && result.parent && (
                  <NavCard
                    label={reinforceLabel}
                    onClick={() =>
                      result.parent &&
                      navigate(`/memories/${result.parent.id}`, {
                        state: { canManage: canDeleteRecord },
                      })
                    }
                  />
                )}
                <BodyCard
                  header={
                    <>
                      <MemoryStatusBadge status={entry.status} kind={entry.kind} />
                      {entry.kind === 'quote' && (
                        <span className="text-xs font-medium text-primary">
                          强化 {entry.reinforceCount}
                        </span>
                      )}
                    </>
                  }
                  content={entry.content}
                  exposition={entry.exposition}
                />
                <BackgroundCard background={entry.background} />
                <SourceCard source={result.source} />
                <DeletedNotice
                  title={
                    entry.deletedReason === 'evicted'
                      ? entry.kind === 'reinforce'
                        ? '系统已清理这条冗余强化'
                        : '系统已自动淘汰这条记忆'
                      : entry.kind === 'reinforce'
                        ? '这条强化已被删除'
                        : '这条记忆已被删除'
                  }
                  description={
                    entry.deletedReason === 'evicted'
                      ? entry.kind === 'reinforce'
                        ? '记忆容量满时，系统优先清理了所属记忆仍有多条强化的冗余记录。'
                        : '记忆容量满时，系统淘汰了零召回且最久未活动的一条。'
                      : '需要时可以恢复。'
                  }
                />
                {canRestore && (
                  <Button
                    size="lg"
                    className="w-full"
                    onClick={() => void confirmRestore()}
                    disabled={restoring}
                  >
                    {restoring
                      ? '恢复中…'
                      : entry.kind === 'reinforce'
                        ? '恢复这条强化'
                        : '恢复这条记忆'}
                  </Button>
                )}
              </>
            ) : (
              <div className="flex min-h-[50vh] items-center justify-center px-6">
                <p className="text-sm text-muted-foreground">这条记忆已删除</p>
              </div>
            )
          ) : entry.kind === 'quote' ? (
            <>
              <BodyCard
                header={
                  <>
                    <MemoryStatusBadge status={entry.status} kind="quote" />
                    <span className="text-xs font-medium text-primary">
                      强化 {entry.reinforceCount}
                    </span>
                  </>
                }
                content={entry.content}
                exposition={entry.exposition}
              />
              <BackgroundCard background={entry.background} />
              <SourceCard source={result.source} />
              <ChildListCard
                title={`强化记录 ${activeReinforces.length}`}
                rows={[...activeReinforces, ...draftReinforces]}
                canDelete={canDeleteRecord}
              />
              <ChildListCard
                title={`已删除的强化 ${deletedReinforces.length}`}
                rows={deletedReinforces}
                canDelete={canDeleteRecord}
                deleted
              />
              <ChildListCard title="遗忘记录" rows={forgotChildren} canDelete={canDeleteRecord} />
              {canDeleteRecord && (
                <button
                  type="button"
                  onClick={() => setConfirmOpen(true)}
                  className="w-full rounded-xl border border-border bg-background px-3.5 py-3.5 text-center text-base font-medium text-[#f44336] active:bg-muted/50"
                >
                  删除这条记忆
                </button>
              )}
            </>
          ) : entry.kind === 'reinforce' ? (
            <>
              {result.parent && (
                <NavCard
                  label={reinforceLabel}
                  onClick={() =>
                    result.parent &&
                    navigate(`/memories/${result.parent.id}`, {
                      state: { canManage: canDeleteRecord },
                    })
                  }
                />
              )}
              <BodyCard
                header={<MemoryStatusBadge status={entry.status} kind="reinforce" />}
                content={entry.content}
                exposition={entry.exposition}
              />
              <BackgroundCard background={entry.background} />
              <SourceCard source={result.source} />
              <ChildListCard title="遗忘记录" rows={forgotChildren} canDelete={canDeleteRecord} />
              {canDeleteRecord && (
                <button
                  type="button"
                  onClick={() => setConfirmOpen(true)}
                  className="w-full rounded-xl border border-border bg-background px-3.5 py-3.5 text-center text-base font-medium text-[#f44336] active:bg-muted/50"
                >
                  删除这条强化
                </button>
              )}
            </>
          ) : (
            <>
              {result.parent && (
                <NavCard
                  label={
                    result.parent.kind === 'reinforce'
                      ? `撤回了「${summarize(result.parent.content)}」`
                      : `遗忘了「${summarize(result.parent.content)}」`
                  }
                  onClick={() =>
                    result.parent &&
                    navigate(`/memories/${result.parent.id}`, {
                      state: { canManage: canDeleteRecord },
                    })
                  }
                />
              )}
              <BodyCard
                header={<MemoryStatusBadge status={entry.status} kind="forgot" />}
                content={entry.content}
                exposition={entry.exposition}
              />
              <BackgroundCard background={entry.background} />
              <SourceCard source={result.source} />
            </>
          )}
        </div>
      </div>

      <Drawer open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>
              {entry?.kind === 'reinforce' ? '删除这条强化？' : '删除这条记忆？'}
            </DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">{deleteDescription}</DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void confirmDelete()}
              disabled={deleting}
            >
              {deleting ? '删除中…' : '删除'}
            </Button>
            <Button
              variant="ghost"
              size="lg"
              onClick={() => setConfirmOpen(false)}
              disabled={deleting}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
