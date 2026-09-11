import type { TaskEvent } from '../schemas/task-events'

export interface OpeningHistoryOmission {
  fromId: number
  toId: number
  count: number
}

export interface OpeningHistorySelection {
  events: TaskEvent[]
  omissions: OpeningHistoryOmission[]
  estimatedTokens: number
  filtered: boolean
  overflow: boolean
}

export interface OpeningHistorySelectionOptions {
  budget: number
  estimateEvent(event: TaskEvent): number
  estimateOmission(omission: OpeningHistoryOmission): number
}

const BOSS_NEIGHBOR_RANK = 100
const EDGE_ATTACHMENT_RANK = 90
const MIDDLE_ATTACHMENT_RANK = 80
const ATTACHMENT_NEIGHBOR_RANK = 70
const SYSTEM_RANK = 50
const ORDINARY_RANK = 40

function isAttachment(event: TaskEvent): boolean {
  return (
    'content' in event &&
    typeof event.content === 'string' &&
    event.content.includes('mention://attachment/')
  )
}

function isSystemEvent(event: TaskEvent): boolean {
  return (
    event.authorType === 'system' ||
    event.type === 'agents_updated' ||
    event.type === 'tasks_linked' ||
    event.type === 'auto_follow_up' ||
    event.type === 'pull_request_merged' ||
    event.type === 'task_triggered' ||
    event.type === 'task_created' ||
    event.type === 'task_closed' ||
    event.type === 'task_reopened'
  )
}

function omissionsFor(events: TaskEvent[], selected: Set<number>): OpeningHistoryOmission[] {
  const omissions: OpeningHistoryOmission[] = []
  let start = -1
  for (let index = 0; index <= events.length; index += 1) {
    const omitted = index < events.length && !selected.has(events[index].id)
    if (omitted && start < 0) start = index
    if (!omitted && start >= 0) {
      const from = events[start]
      const to = events[index - 1]
      if (from && to) omissions.push({ fromId: from.id, toId: to.id, count: index - start })
      start = -1
    }
  }
  return omissions
}

export function rankOpeningCandidates(
  events: TaskEvent[],
  selected: Set<number>,
): Array<{ rank: number; event: TaskEvent }> {
  const firstTwenty = new Set(events.slice(0, 20).map((event) => event.id))
  const lastTwenty = new Set(events.slice(-20).map((event) => event.id))
  const bossIndices = events.flatMap((event, index) =>
    event.authorType === 'human' ? [index] : [],
  )
  const edgeIndices = [
    ...events.slice(0, 10).map((_, index) => index),
    ...events.slice(-10).map((_, index) => events.length - 10 + index),
  ]
  const attachmentIndices = events.flatMap((event, index) => (isAttachment(event) ? [index] : []))
  const stageIndices = events.flatMap((event, index) =>
    event.type === 'workflow_action' ? [index] : [],
  )
  const ranks: Array<{ rank: number; event: TaskEvent }> = []

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!event || selected.has(event.id)) continue
    const candidates: number[] = []
    for (const anchor of [...bossIndices, ...edgeIndices]) {
      const distance = Math.abs(index - anchor)
      if (distance > 0) candidates.push(BOSS_NEIGHBOR_RANK - (distance - 1) * 10)
    }
    for (const anchor of attachmentIndices) {
      const distance = Math.abs(index - anchor)
      if (distance === 0)
        candidates.push(
          firstTwenty.has(event.id) || lastTwenty.has(event.id)
            ? EDGE_ATTACHMENT_RANK
            : MIDDLE_ATTACHMENT_RANK,
        )
      else candidates.push(ATTACHMENT_NEIGHBOR_RANK - (distance - 1) * 10)
    }
    for (const anchor of stageIndices) {
      const distance = Math.abs(index - anchor)
      if (distance === 0) candidates.push(EDGE_ATTACHMENT_RANK)
      else candidates.push(ATTACHMENT_NEIGHBOR_RANK - (distance - 1) * 10)
    }
    if (isSystemEvent(event)) candidates.push(SYSTEM_RANK)
    else candidates.push(ORDINARY_RANK)
    ranks.push({ rank: Math.max(...candidates), event })
  }
  return ranks
    .sort((left, right) => left.rank - right.rank || left.event.id - right.event.id)
    .reverse()
}

export function selectOpeningHistory(
  inputEvents: TaskEvent[],
  options: OpeningHistorySelectionOptions,
): OpeningHistorySelection {
  const events = [...inputEvents].sort((left, right) => left.id - right.id)
  const total = events.reduce((sum, event) => sum + options.estimateEvent(event), 0)
  if (total <= options.budget)
    return { events, omissions: [], estimatedTokens: total, filtered: false, overflow: false }

  const selected = new Set<number>()
  for (const event of events.filter(
    (event, index) =>
      event.authorType === 'human' || index < 10 || index >= Math.max(0, events.length - 10),
  ))
    selected.add(event.id)
  const p0Tokens = events
    .filter((event) => selected.has(event.id))
    .reduce((sum, event) => sum + options.estimateEvent(event), 0)
  let estimated =
    p0Tokens +
    omissionsFor(events, selected).reduce(
      (sum, omission) => sum + options.estimateOmission(omission),
      0,
    )
  const overflow = estimated > options.budget
  if (!overflow) {
    for (const { event } of rankOpeningCandidates(events, selected)) {
      const next = new Set(selected)
      next.add(event.id)
      const omissions = omissionsFor(events, next)
      const nextEstimated =
        [...next].reduce((sum, id) => {
          const candidate = events.find((item) => item.id === id)
          return sum + (candidate ? options.estimateEvent(candidate) : 0)
        }, 0) + omissions.reduce((sum, omission) => sum + options.estimateOmission(omission), 0)
      if (nextEstimated <= options.budget) {
        selected.add(event.id)
        estimated = nextEstimated
      }
    }
  }
  const omissions = omissionsFor(events, selected)
  estimated =
    [...selected].reduce((sum, id) => {
      const event = events.find((candidate) => candidate.id === id)
      return sum + (event ? options.estimateEvent(event) : 0)
    }, 0) + omissions.reduce((sum, omission) => sum + options.estimateOmission(omission), 0)
  return {
    events: events.filter((event) => selected.has(event.id)),
    omissions,
    estimatedTokens: estimated,
    filtered: true,
    overflow,
  }
}
