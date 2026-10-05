import type { PullRequestLink, TaskEvent } from '@/lib/schemas/task-events.js'

/** 合并失败 / 结果未知的提示载荷；uncertain=true 表示「可能已成功，待确认」。 */
export interface PullRequestMergeFailure {
  message: string
  uncertain: boolean
  computerName?: string | null
}

export interface PullRequestProjection {
  state: NonNullable<PullRequestLink['state']>
  lastRefreshedAt: number
  /** 客户端瞬时状态：该 PR 正在执行合并。不来自事件/服务端，不落库。 */
  merging?: boolean
  /** 该 PR 上一次合并失败 / 结果未知的原因；客户端瞬时状态，刷新不覆盖。 */
  mergeFailure?: PullRequestMergeFailure
}

/** 投影到链接上的视图类型；merging 是唯一叠加到链接上的客户端瞬时字段。 */
export type ProjectedPullRequestLink = PullRequestLink & { merging?: boolean }

export type PullRequestProjectionState = Record<string, PullRequestProjection>

export function pullRequestProjectionKey(link: PullRequestLink): string {
  return link.canonicalUrl
}

/**
 * 用新的持久状态更新一个投影条目。
 *
 * 单一写入规则：PR 结束时（merged / closed）清掉 mergeFailure；仍进行中时保留。
 * 这样「拉最新信息」不会覆盖掉「PR 仍未合并」的失败原因，PR 结束后旧错误自动消失。
 */
export function applyPullRequestState(
  entry: PullRequestProjection | undefined,
  state: NonNullable<PullRequestLink['state']>,
  lastRefreshedAt: number,
): PullRequestProjection {
  const next: PullRequestProjection = { ...entry, state, lastRefreshedAt }
  if (state === 'merged' || state === 'closed') delete next.mergeFailure
  return next
}

export function collectPullRequestProjections(
  events: TaskEvent[],
  current: PullRequestProjectionState,
): PullRequestProjectionState {
  let next = current
  for (const event of events) {
    if (!('pullRequestLinks' in event) || !event.pullRequestLinks) continue
    for (const link of event.pullRequestLinks) {
      if (link.state === undefined || link.lastRefreshedAt === undefined) continue
      const key = pullRequestProjectionKey(link)
      if (next[key]?.lastRefreshedAt > link.lastRefreshedAt) continue
      if (next === current) next = { ...current }
      // 保留 merging 等瞬时字段；merged / closed 时清 mergeFailure。
      next[key] = applyPullRequestState(next[key], link.state, link.lastRefreshedAt)
    }
  }
  return next
}

export function projectPullRequestLinks(
  links: PullRequestLink[] | undefined,
  projections: PullRequestProjectionState,
): ProjectedPullRequestLink[] | undefined {
  return links?.map((link) => {
    const projection = projections[pullRequestProjectionKey(link)]
    if (!projection) return link
    // 投影已是最新（写入侧单调）：覆盖 state / merging；mergeFailure 不进链接数据。
    return {
      ...link,
      state: projection.state,
      lastRefreshedAt: projection.lastRefreshedAt,
      ...(projection.merging ? { merging: true } : {}),
    }
  })
}
