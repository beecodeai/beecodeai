/**
 * Task Store — 类型定义与公共工具
 *
 * 从 task-store.ts 拆分，保持主文件低于 300 行。
 */
import type { PullRequestLink, TaskConfig, TaskEvent } from '@/lib/schemas/task-events.js'
import type { TaskResponse } from '@/lib/schemas/tasks-api.js'
import type {
  PullRequestMergeFailure,
  PullRequestProjectionState,
} from '@/services/pull-request-projection.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'

export interface RefreshTaskMetadataOptions extends StoreRefreshOptions {
  /**
   * false = 只更新 taskById（补齐展示数据），不并入 open/closed 列表索引、不改 closedTotal。
   * 用于补齐「事件引用的其他任务」元数据：这些任务本就在服务端 total 里，
   * 不能因为展示需要而被当成「状态变化」挪进列表。
   * 默认 true：保留任务状态变化时挪动列表索引的既有语义。
   */
  updateListIndex?: boolean
}

// ---------------------------------------------------------------------------
// 乐观更新 ID 计数器（负数，避免与服务端 ID 冲突）
// ---------------------------------------------------------------------------

export let optimisticIdCounter = -1

export function decrementOptimisticId(): number {
  return optimisticIdCounter--
}

/** 读状态的两张映射：已读水位 + 水位对应事件的时间。必须成对更新。 */
export interface ReadState {
  lastReadEventId: Record<string, number>
  lastReadEventAt: Record<string, number>
}

/**
 * 合并服务端读快照。水位单调只增；时间跟随胜出的水位，不能单独对时间取 max。
 *
 * task/get、task/list 返回的是「读快照」，可能早于一个并发 markReadThrough 的提交。
 * 旧快照（水位更低）不能回退水位，也不能覆盖已记录的时间；水位被接受时，
 * 时间同步改成这条水位对应的事件时间。
 */
export function mergeReadState(
  state: ReadState,
  taskId: number,
  serverWatermark: number,
  serverReadAt: number | null | undefined,
): ReadState {
  // 只返回两张 map，绝不返回整个 store state：调用点会在 mergeTaskState 之后展开，
  // 返回整个 state 会把本次 task/get 的新快照覆盖回旧 taskById。
  const unchanged = {
    lastReadEventId: state.lastReadEventId,
    lastReadEventAt: state.lastReadEventAt,
  }
  const current = state.lastReadEventId[taskId] ?? 0
  if (serverWatermark < current) return unchanged
  const lastReadEventId =
    serverWatermark === current
      ? state.lastReadEventId
      : { ...state.lastReadEventId, [taskId]: serverWatermark }
  const lastReadEventAt =
    serverReadAt == null
      ? state.lastReadEventAt
      : { ...state.lastReadEventAt, [taskId]: serverReadAt }
  if (lastReadEventId === state.lastReadEventId && lastReadEventAt === state.lastReadEventAt)
    return unchanged
  return { lastReadEventId, lastReadEventAt }
}

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

export interface GroupedTasks {
  pinned: TaskConfig[]
  inProgress: TaskConfig[]
  backlog: TaskConfig[]
  closed: TaskConfig[]
}

export interface TaskState {
  taskById: Record<string, TaskConfig>
  openTaskIds: number[]
  closedPageIds: number[]
  closedPageCursor: string | null
  closedHasMore: boolean
  closedTotal: number
  /** 当前 closed 列表所加载的 team 范围；null = 全部可见团队。仅 closedLoaded=true 时有意义。 */
  closedQueryTeamId: number | null
  /** 当前 closed 列表使用的服务端筛选；closed 懒加载分页无法客户端筛选，故保留。 */
  closedQueryFilter: 'mine' | null
  /** 当前 closed 数据所属清单 id；仅 closedLoaded=true 时有意义。 */
  /** closed 加载代次；resetClosedTasks 递增，用于丢弃跨清单/失效的在途响应。 */
  closedGeneration: number
  /** 当前清单的 closed 首页是否已拉取（懒加载）；切换清单会重置。 */
  closedLoaded: boolean
  /** closed 分组加载中（用于首次展开/翻页的可见反馈）。 */
  closedLoading: boolean
  /** closed 分组加载失败；必须在界面可见，不能静默隐藏。 */
  closedError: string | null
  eventLogs: Record<string, TaskEvent[]>
  /** Mutable PR cache projection, kept separate from immutable task events. */
  pullRequestStates: PullRequestProjectionState
  lastReadEventId: Record<string, number>
  /** 已读水位对应事件的 createdAt；与 lastReadEventId 同一次 set 更新。 */
  lastReadEventAt: Record<string, number>
  /**
   * 每个任务已从服务端「连续拉取」到的事件 ID 水位，仅 loadTask 推进。
   * 不能用 eventLogs 的 max(id) 当增量游标：本地 applyEvent（自己的评论）
   * 会插入高于水位的事件，取 max 会跳过中间尚未拉取的事件，永久缺事件。
   */
  lastSyncedEventId: Record<string, number>
  loading: boolean
  error: string | null
  /** 完整错误信息（含 stack），用于调试和复制 */
  errorDetail: string | null
  /** 评论发送中（阻塞连续发送） */
  sending: boolean
  /** 当前打开的任务详情 id；重连后只对它补拉一次 Task Event，避免逐任务重拉。 */
  openDetailTaskId: number | null
}

export interface TaskActions {
  /** 首屏/重连：分页拉取「全部可见 open」（不带清单、不带服务端过滤）。 */
  refreshTaskLists: (options?: StoreRefreshOptions) => Promise<void>
  /** 展开「已关闭」时按当前清单拉取首页（懒加载）。 */
  loadClosedTasks: (scope: { teamId: number }) => Promise<void>
  /** 切换清单：清空 closed 缓存并使在途响应失效（零网络请求）。 */
  resetClosedTasks: () => void
  /** 记录当前打开的任务详情（打开/关闭时由 detail 页维护）。 */
  setOpenDetailTaskId: (taskId: number | null) => void
  loadMoreClosedTasks: () => Promise<void>
  refreshTaskMetadata: (taskId: number, options?: RefreshTaskMetadataOptions) => Promise<void>
  loadTask: (taskId: number, options?: StoreRefreshOptions) => Promise<void>
  applyEvent: (event: TaskEvent) => void
  addTask: (data: {
    teamId: number
    repoId: number
    title: string
    description?: string
    agentChanges?: import('../lib/sdk/modules/task.js').TaskAgentChange[]
    isRecurring?: boolean
    recurrenceRule?: string | null
    dtstart?: number | null
    recurringAgentIds?: number[]
  }) => Promise<TaskConfig>
  /** 处理 task.created 全局通知：用 Server TaskResponse 转换后追加到 tasks */
  addTaskFromApi: (task: TaskResponse) => void
  /** 设置某个 task 的完整事件日志（启动 / 历史重放） */
  setEventLogs: (taskId: number, events: TaskEvent[]) => void
  /** Record one successful live PR view without modifying eventLogs. */
  recordPullRequestState: (
    identity: PullRequestLink,
    state: NonNullable<PullRequestLink['state']>,
    lastRefreshedAt: number,
  ) => void
  /** 该 PR 开始合并（客户端瞬时状态，按 canonicalUrl 隔离）。幂等；会清掉上一次的 mergeFailure。 */
  beginPullRequestMerge: (identity: PullRequestLink) => void
  /** 该 PR 合并结束（成功/失败/结果未知都调用），清除 merging；保留 mergeFailure。幂等。 */
  endPullRequestMerge: (identity: PullRequestLink) => void
  /** 批量记录观察到的 PR 状态（如附件 resolveLinks 结果），按 canonicalUrl 单调更新。 */
  recordPullRequestStates: (links: PullRequestLink[]) => void
  /** 记录该 PR 本次合并失败 / 结果未知的原因（按 canonicalUrl 隔离）。 */
  recordPullRequestMergeFailure: (
    identity: PullRequestLink,
    failure: PullRequestMergeFailure,
  ) => void
  /**
   * 发送评论（乐观更新）：
   * 1. 立即插入 pending 乐观事件
   * 2. 调用 API
   * 3. 成功 → 原位替换为真实数据
   * 4. 失败 → 标记为 failed
   */
  addComment: (
    params: import('@/lib/schemas/comments-api.js').CreateCommentParams,
  ) => Promise<{ ok: true } | { ok: false; error: string }>
  /** 移除乐观事件（用于重试前清理） */
  removeOptimisticComment: (optimisticKey: string) => void
  /** 取某个 task 的最后一条 comment 内容（用于首页卡片 preview） */
  getLastCommentPreview: (taskId: number) => string | null
  updateTask: (
    id: number,
    updates: {
      title?: string
      description?: string
      isRecurring?: boolean
      recurrenceRule?: string | null
      dtstart?: number | null
      timezone?: string
      recurringAgentIds?: number[]
      teamId?: number
      repoId?: number
    },
  ) => Promise<void>
  updateAutoFollowUp: (id: number, enabled: boolean) => Promise<void>
  setPinned: (id: number, pinned: boolean) => Promise<void>
  setWatching: (id: number, watching: boolean) => Promise<void>
  setOwner: (id: number, userId: number | null) => Promise<void>
  setParent: (id: number, parentTaskId: number | null) => Promise<void>
  triggerTask: (taskId: number) => Promise<TaskConfig>
  closeTask: (id: number, permanent?: boolean) => Promise<void>
  reopenTask: (id: number) => Promise<void>
  markReadThrough: (taskId: number, eventId: number) => void
  markAsRead: (taskId: number) => void
  isUnread: (taskId: number) => boolean
  isMentioned: (taskId: number) => boolean
  getGroupedTasks: (
    teamId?: number,
    tasksOverride?: Record<string, TaskConfig>,
    teams?: import('./team-store.js').TeamConfig[],
    mineUserId?: number,
  ) => GroupedTasks
  getTask: (id: number) => TaskConfig | undefined
  clearError: () => void
}

// ---------------------------------------------------------------------------
// 字段映射
// ---------------------------------------------------------------------------

export function fromApi(r: TaskResponse): TaskConfig {
  const agentIds = r.agentIds ?? []
  const pausedAgentIds = r.pausedAgentIds ?? []
  return {
    id: r.id,
    repoId: r.repoId,
    teamId: r.teamId,
    repoName: r.repoName,
    teamMemberIds: r.teamMemberIds,
    teamAgentIds: r.teamAgentIds,
    title: r.title,
    // task/list 不返回 description：保留 undefined，合并时用 preserveDetailFields 区分
    // 「本次没返回」与「显式空描述」。
    description: r.description,
    status: r.status,
    agentIds,
    pausedAgentIds,
    executorAgentId: r.executorAgentId ?? null,
    reviewerAgentId: r.reviewerAgentId ?? null,
    workflowStage: r.workflowStage,
    privilegedMode: r.privilegedMode ?? false,
    lastEventId: r.lastEventId ?? null,
    parentTaskId: r.parentTaskId ?? null,
    parentTitle: r.parentTitle ?? null,
    externalSourceKey: r.externalSourceKey ?? null,
    relatedIds: r.relatedIds ?? [],
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    closedAt: r.closedAt,
    isRecurring: r.isRecurring ?? false,
    ownerUserId: r.ownerUserId ?? null,
    ownerAccessDenied: r.ownerAccessDenied ?? false,
    createdByUserId: r.createdByUserId ?? null,
    pinnedAt: r.pinnedAt ?? null,
    watching: r.watching ?? false,
    lastMentionEventId: r.lastMentionEventId ?? null,
    recurrenceRule: r.recurrenceRule ?? null,
    dtstart: r.dtstart ?? null,
    timezone: r.timezone ?? 'UTC',
    nextRunAt: r.nextRunAt ?? null,
    lastTriggeredAt: r.lastTriggeredAt ?? null,
    recurringAgentIds: r.recurringAgentIds ?? [],
    credentialIds: r.credentialIds ?? [],
    autoFollowUpEnabled: r.autoFollowUpEnabled ?? false,
    autoFollowUpLastActivityAt: r.autoFollowUpLastActivityAt ?? null,
  }
}

/**
 * task/list 响应不带 parentTitle，而列表刷新会用响应整体覆盖 taskById，
 * 会把 task/get 取到的父标题清成 null。父未变时保留已取到的标题。
 */
export function preserveParentTitle(next: TaskConfig, prev: TaskConfig | undefined): TaskConfig {
  if (
    next.parentTitle === null &&
    next.parentTaskId !== null &&
    prev?.parentTaskId === next.parentTaskId
  ) {
    return { ...next, parentTitle: prev.parentTitle }
  }
  return next
}

/**
 * 列表响应（task/list）不返回 description、parentTitle 等详情字段，整体覆盖 taskById 时
 * 会把 task/get 取到的详情清掉。保留父标题，并在本次没返回 description 时沿用已加载值；
 * description 为 '' 表示服务端显式空描述，必须保留空串而不是回退旧值。
 */
export function preserveDetailFields(next: TaskConfig, prev: TaskConfig | undefined): TaskConfig {
  const withParent = preserveParentTitle(next, prev)
  if (withParent.description === undefined && prev?.description !== undefined) {
    return { ...withParent, description: prev.description }
  }
  return withParent
}

/**
 * 从事件流收集「引用了其他任务」的任务 id：
 * - tasks_linked 的 relatedTaskId（对话页「关联了任务 repo#id」用它展示）
 * - authorTaskId（跨任务评论 / 流程动作 / child_event 的 via 标签用它展示）
 * 这些任务可能不在本地缓存（典型是已关闭任务）；补齐元数据后
 * `代码库#编号` 才能解析出真实代码库名。
 */
export function collectReferencedTaskIds(events: TaskEvent[], currentTaskId: number): number[] {
  const ids = new Set<number>()
  for (const event of events) {
    if (event.type === 'tasks_linked' && event.relatedTaskId !== currentTaskId)
      ids.add(event.relatedTaskId)
    if (event.authorTaskId != null && event.authorTaskId !== currentTaskId)
      ids.add(event.authorTaskId)
  }
  return [...ids]
}
