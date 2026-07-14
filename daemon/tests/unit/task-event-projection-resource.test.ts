/**
 * task-event-projection 资源 mention 投影 — 单元测试
 *
 * 覆盖 comment 和 stage_changed 事件中 data-source / repo mention 的投影逻辑。
 */
import { describe, expect, it } from 'vitest'
import {
  applyEventToTask,
  type TaskProjectionState,
} from '../../src/handlers/task-event-projection'
import type { TaskEvent } from '../../src/schemas/task-events'

function makeState(overrides: Partial<TaskProjectionState> = {}): TaskProjectionState {
  return {
    id: 'task-1',
    agentIds: '[]',
    pausedAgentIds: '[]',
    relatedIds: '[]',
    dataSourceIds: '[]',
    referencedRepoIds: '[]',
    ...overrides,
  }
}

function makeCommentEvent(opts: { eventId: number; ts: number; content: string }): TaskEvent {
  return {
    id: opts.eventId,
    task_id: 'task-1',
    type: 'comment',
    author_id: 'test',
    author_type: 'system',
    author_task_id: null,
    created_at: opts.ts,
    content: opts.content,
  }
}

function makeStageChangedEvent(opts: {
  eventId: number
  ts: number
  oldStage: string | null
  newStage: string | null
  content?: string
}): TaskEvent {
  return {
    id: opts.eventId,
    task_id: 'task-1',
    type: 'stage_changed',
    author_id: 'test',
    author_type: 'system',
    author_task_id: null,
    created_at: opts.ts,
    old_stage: opts.oldStage,
    new_stage: opts.newStage,
    content: opts.content,
  }
}

describe('applyEventToTask — 资源 mention 投影', () => {
  // ── comment 事件 ──

  it('comment 含 data-source mention → 投影到 dataSourceIds', () => {
    const state = makeState()
    const event = makeCommentEvent({
      eventId: 1,
      ts: 1000,
      content: '请参考 [@ds1](mention://data-source/ds1)',
    })
    const result = applyEventToTask(event, state)
    expect(result.dataSourceIds).toBe(JSON.stringify(['ds1']))
    expect(result.referencedRepoIds).toBeUndefined()
  })

  it('comment 含 repo mention → 投影到 referencedRepoIds', () => {
    const state = makeState()
    const event = makeCommentEvent({
      eventId: 1,
      ts: 1000,
      content: '看 [@repo-a](mention://repo/repo-a) 的代码',
    })
    const result = applyEventToTask(event, state)
    expect(result.referencedRepoIds).toBe(JSON.stringify(['repo-a']))
    expect(result.dataSourceIds).toBeUndefined()
  })

  it('comment 同时含 data-source 和 repo mention → 两者都投影', () => {
    const state = makeState()
    const event = makeCommentEvent({
      eventId: 1,
      ts: 1000,
      content: '参考 [@ds1](mention://data-source/ds1) 和 [@repo-a](mention://repo/repo-a)',
    })
    const result = applyEventToTask(event, state)
    expect(result.dataSourceIds).toBe(JSON.stringify(['ds1']))
    expect(result.referencedRepoIds).toBe(JSON.stringify(['repo-a']))
  })

  it('comment 已有字段 → 新 mention 去重合并', () => {
    const state = makeState({
      dataSourceIds: JSON.stringify(['ds1']),
      referencedRepoIds: JSON.stringify(['repo-a']),
    })
    const event = makeCommentEvent({
      eventId: 1,
      ts: 1000,
      content:
        '再看 [@ds1](mention://data-source/ds1) 和 [@ds2](mention://data-source/ds2) 还有 [@repo-b](mention://repo/repo-b)',
    })
    const result = applyEventToTask(event, state)
    const dsIds = JSON.parse(result.dataSourceIds as string) as string[]
    expect(dsIds).toHaveLength(2)
    expect(dsIds).toContain('ds1')
    expect(dsIds).toContain('ds2')
    const repoIds = JSON.parse(result.referencedRepoIds as string) as string[]
    expect(repoIds).toHaveLength(2)
    expect(repoIds).toContain('repo-a')
    expect(repoIds).toContain('repo-b')
  })

  it('comment 无 mention → 不修改资源字段', () => {
    const state = makeState()
    const event = makeCommentEvent({
      eventId: 1,
      ts: 1000,
      content: '普通评论，无任何 mention',
    })
    const result = applyEventToTask(event, state)
    expect(result.dataSourceIds).toBeUndefined()
    expect(result.referencedRepoIds).toBeUndefined()
  })

  it('comment 无 content → 返回 base，不修改任何字段', () => {
    const state = makeState()
    const event: TaskEvent = {
      id: 1,
      task_id: 'task-1',
      type: 'comment',
      author_id: 'test',
      author_type: 'system',
      author_task_id: null,
      created_at: 1000,
      content: '',
    }
    const result = applyEventToTask(event, state)
    expect(result.dataSourceIds).toBeUndefined()
    expect(result.referencedRepoIds).toBeUndefined()
  })

  // ── stage_changed 事件 ──

  it('stage_changed 含 content data-source mention → 投影', () => {
    const state = makeState()
    const event = makeStageChangedEvent({
      eventId: 1,
      ts: 1000,
      oldStage: 'discussing',
      newStage: 'developing',
      content: '开始开发，请参考 [@ds1](mention://data-source/ds1)',
    })
    const result = applyEventToTask(event, state)
    expect(result.dataSourceIds).toBe(JSON.stringify(['ds1']))
    expect(result.stage).toBe('developing')
  })

  it('stage_changed 含 content repo mention → 投影', () => {
    const state = makeState()
    const event = makeStageChangedEvent({
      eventId: 1,
      ts: 1000,
      oldStage: 'discussing',
      newStage: 'developing',
      content: '参考 [@repo-a](mention://repo/repo-a)',
    })
    const result = applyEventToTask(event, state)
    expect(result.referencedRepoIds).toBe(JSON.stringify(['repo-a']))
  })

  it('stage_changed 无 content → 仅更新 stage，不修改资源字段', () => {
    const state = makeState()
    const event = makeStageChangedEvent({
      eventId: 1,
      ts: 1000,
      oldStage: 'discussing',
      newStage: 'developing',
    })
    const result = applyEventToTask(event, state)
    expect(result.stage).toBe('developing')
    expect(result.dataSourceIds).toBeUndefined()
    expect(result.referencedRepoIds).toBeUndefined()
  })
})
