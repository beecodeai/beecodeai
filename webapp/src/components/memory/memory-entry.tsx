/**
 * 记忆只读展示片段：正文、背景、来源、所属记忆与删除说明。
 *
 * 记忆详情页和任务内 MemorySheet 共用，保证文案、状态和样式只有一套；
 * 组件只依赖 components / lib / services，不反向依赖 pages。
 */
import { ChevronRight } from 'lucide-react'
import type { MemoryEntry, MemoryGetResult, MemorySource } from '@/lib/schemas/memories-api'
import { errorText, isSdkError } from '@/lib/sdk'
import { useUserStore } from '@/services/user-store'
import {
  formatMemoryRelativeTime,
  MemoryCard,
  MemorySectionTitle,
  MemoryStatusBadge,
  memoryStatusBadge,
} from './presentation'

export interface MemoryNotice {
  title: string
  description: string
}

/**
 * 详情页与弹层共用的展示状态：
 * - parent-unavailable：强化所属的 quote 被删 / 遗忘，自身不可恢复；
 * - deleted：已删且可说明原因（手动 / 容量淘汰）；
 * - deleted-hidden：已删但没有可展示原因；
 * - normal：正常记录。
 */
export type MemoryDisplayState =
  | { kind: 'normal' }
  | { kind: 'parent-unavailable'; notice: MemoryNotice }
  | { kind: 'deleted'; notice: MemoryNotice }
  | { kind: 'deleted-hidden' }

export function memoryDisplayState(result: MemoryGetResult): MemoryDisplayState {
  const { entry } = result
  const parentUnavailable =
    entry.kind === 'reinforce' &&
    (entry.deletedReason === 'parent-deleted' || entry.deletedReason === 'parent-forgotten')

  if (parentUnavailable) {
    return {
      kind: 'parent-unavailable',
      notice: {
        title: entry.deletedReason === 'parent-forgotten' ? '所属记忆已被遗忘' : '所属记忆已删除',
        description:
          entry.deletedReason === 'parent-forgotten'
            ? '这条强化无法恢复。'
            : entry.selfDeleted
              ? '先恢复所属记忆，再恢复这条强化。'
              : '恢复所属记忆后，这条强化会一起回来。',
      },
    }
  }

  if (entry.deletedAt !== null) {
    if (entry.deletedReason === 'evicted' || entry.deletedReason === 'manual') {
      const evicted = entry.deletedReason === 'evicted'
      const reinforce = entry.kind === 'reinforce'
      return {
        kind: 'deleted',
        notice: {
          title: evicted
            ? reinforce
              ? '系统已按价值淘汰这条强化'
              : '系统已自动淘汰这条记忆'
            : reinforce
              ? '这条强化已被删除'
              : '这条记忆已被删除',
          description: evicted
            ? reinforce
              ? '记忆容量满时，系统按价值淘汰了这条强化。'
              : '记忆容量满时，系统淘汰了价值最低、最久未活动的一条。'
            : '已删除，不再生效。',
        },
      }
    }
    return { kind: 'deleted-hidden' }
  }

  return { kind: 'normal' }
}

/** 详情页 / 弹层统一的加载失败文案；不存在的错误码换成用户能看懂的话。 */
export function memoryLoadErrorText(cause: unknown): string {
  return isSdkError(cause) && cause.code === 'ObjectNotFound'
    ? errorText(cause, '记忆不存在或已删除')
    : errorText(cause)
}

function summarize(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > max ? `${compact.slice(0, max)}…` : compact
}

/** 正文卡：状态徽标 + 强化数（仅 quote）+ 正文 + 理论内涵。 */
export function MemoryBodyCard({ entry }: { entry: MemoryEntry }) {
  const hasBadge = memoryStatusBadge(entry.status, entry.kind) !== null
  const showCount = entry.kind === 'quote'
  return (
    <MemoryCard>
      {(hasBadge || showCount) && (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <MemoryStatusBadge status={entry.status} kind={entry.kind} />
          {showCount && (
            <span className="text-xs font-medium text-primary">强化 {entry.reinforceCount}</span>
          )}
        </div>
      )}
      <p className="whitespace-pre-wrap break-words text-[17px] font-medium leading-[27px] text-foreground">
        {entry.content}
      </p>
      {entry.exposition.trim() && (
        <div className="mt-3">
          <MemorySectionTitle>理论内涵</MemorySectionTitle>
          <p className="mt-1 whitespace-pre-wrap break-words text-[15px] leading-6 text-foreground">
            {entry.exposition}
          </p>
        </div>
      )}
    </MemoryCard>
  )
}

export function MemoryBackgroundCard({ background }: { background: string }) {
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

/** 来源卡：原话 + 提议人 + 相对时间 + 来源任务。 */
export function MemorySourceCard({
  source,
  onTaskClick,
}: {
  source: MemorySource
  onTaskClick: (taskId: number) => void
}) {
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
        <button type="button" className="text-primary" onClick={() => onTaskClick(source.taskId)}>
          {source.taskTitle ?? `任务 #${source.taskId}`}
        </button>
      </div>
    </MemoryCard>
  )
}

/** 所属记忆入口：强化 / 遗忘 / 父条不可用时指向父条。 */
export function MemoryParentCard({
  result,
  summaryMax = 24,
  onClick,
}: {
  result: MemoryGetResult
  summaryMax?: number
  onClick: () => void
}) {
  const { entry, parent } = result
  if (!parent) return null

  const summary = summarize(parent.content, summaryMax)
  const label =
    entry.deletedReason === 'parent-deleted' || entry.deletedReason === 'parent-forgotten'
      ? `所属记忆「${summary}」`
      : entry.kind === 'reinforce'
        ? `强化了「${summary}」`
        : entry.kind === 'forgot'
          ? parent.kind === 'reinforce'
            ? `撤回了「${summary}」`
            : `遗忘了「${summary}」`
          : `所属记忆「${summary}」`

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

/** 删除 / 所属记忆不可用的说明卡；不提供恢复按钮。 */
export function MemoryDeletedNotice({ notice }: { notice: MemoryNotice }) {
  return (
    <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-3.5">
      <p className="text-[15px] font-semibold text-destructive">{notice.title}</p>
      <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{notice.description}</p>
    </div>
  )
}
