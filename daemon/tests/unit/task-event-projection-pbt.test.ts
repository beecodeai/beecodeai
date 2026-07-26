/**
 * task-event-projection PBT — 用 fast-check 随机生成事件序列，验证投影逻辑的不变量。
 *
 * 覆盖的核心对象：daemon/src/handlers/task-event-projection.ts 的 applyEventToTask
 *
 * 测试的不变量：
 * 1. active ∩ paused = ∅ — 同一 agent 不能同时出现在 active 和 paused
 * 2. 无重复 — active 和 paused 列表中无重复 ID
 * 3. removed → 从 active 和 paused 中清除
 * 4. added 之前 paused 的 → 从 paused 清除
 * 5. stage_changed add_agents → 不重复添加到 active
 * 6. 事件序列回放确定性 — 同一事件序列多次投影结果一致
 */
import fc from 'fast-check'
import { describe, it } from 'vitest'
import type { TaskConfig } from '../../../webapp/src/lib/schemas/task-events'
// webapp 的状态机投影实现（用于交叉验证 daemon 和 webapp 逻辑一致）
import { applyEvent as webappApplyEvent } from '../../../webapp/src/services/task-state-machine'
import { applyEventToTask } from '../../src/handlers/task-event-projection'
import type { TaskEvent } from '../../src/schemas/task-events'

// ─── 工具函数 ──────────────────────────────────────────────────────────

interface TaskState {
  /** active agent ID 数组 */
  active: string[]
  /** paused agent ID 数组 */
  paused: string[]
}

/** 创建 DB task 行（agentIds / pausedAgentIds 存 JSON 字符串） */
function toDbRow(state: TaskState): {
  id: string
  agentIds: string
  pausedAgentIds?: string | null
  relatedIds?: string | null
} {
  return {
    id: 'task-1',
    agentIds: JSON.stringify(state.active),
    pausedAgentIds: JSON.stringify(state.paused),
  }
}

/**
 * 应用事件并合并结果到 TaskState。
 *
 * applyEventToTask 返回部分更新字段（只包含需要写 DB 的字段），
 * 不包含完整 Task 状态。所以需要先合并再解析。
 */
function applyAndMerge(event: TaskEvent, state: TaskState): TaskState {
  const dbRow = toDbRow(state)
  const patch = applyEventToTask(event, dbRow)

  // 合并 patch 到 state
  const next: TaskState = { ...state }

  if ('agentIds' in patch && typeof patch.agentIds === 'string') {
    next.active = JSON.parse(patch.agentIds) as string[]
  }
  if ('pausedAgentIds' in patch && typeof patch.pausedAgentIds === 'string') {
    next.paused = JSON.parse(patch.pausedAgentIds) as string[]
  }

  return next
}

/** 从 Set 转数组（fast-check 的 fc.set 返回 Set） */
function toArr(s: Set<string>): string[] {
  return [...s]
}

// ─── fast-check arbitraries ────────────────────────────────────────────

/** agent ID：简短字母数字组合 */
const agentIdArb = fc.string({ minLength: 1, maxLength: 8 }).filter((s) => /^[a-z0-9]+$/i.test(s))

/** 至多 6 个 agent ID（返回数组，兼容 makeTask 的 JSON.stringify） */
const agentIdsArb = fc.set(agentIdArb, { maxLength: 6, compare: (a, b) => a === b }).map(toArr)

/**
 * 三组互不相交的 agent ID 集合（added / paused / removed）。
 * filter 确保两两不相交。
 */
const agentsTripleArb = fc
  .tuple(agentIdsArb, agentIdsArb, agentIdsArb)
  .filter(([added, paused, removed]) => {
    const addSet = new Set(added)
    const pauseSet = new Set(paused)
    const removeSet = new Set(removed)
    for (const id of addSet) {
      if (pauseSet.has(id) || removeSet.has(id)) return false
    }
    for (const id of pauseSet) {
      if (removeSet.has(id)) return false
    }
    return true
  })

/**
 * 三组允许重叠的 agent ID 集合（added / paused / removed）。
 * 不 filter，故意测试重叠场景下 added > paused > removed 优先级。
 */
const agentsTripleOverlapArb = fc.tuple(agentIdsArb, agentIdsArb, agentIdsArb)

// ─── 事件生成器 ────────────────────────────────────────────────────────

function makeAgentsUpdatedEvent(opts: {
  eventId: number
  ts: number
  added: string[]
  paused: string[]
  removed: string[]
}): TaskEvent {
  return {
    id: opts.eventId,
    task_id: 'task-1',
    type: 'agents_updated',
    author_id: 'test',
    author_type: 'system',
    author_task_id: null,
    created_at: opts.ts,
    added: opts.added,
    paused: opts.paused,
    removed: opts.removed,
  }
}

function makeStageChangedEvent(opts: {
  eventId: number
  ts: number
  oldStage: string | null
  newStage: string | null
  addAgents?: string[]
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
    add_agents: opts.addAgents && opts.addAgents.length > 0 ? opts.addAgents : undefined,
  }
}

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('applyEventToTask — PBT', () => {
  // 属性 1: agents_updated 后 active 与 paused 始终不相交
  it('agents_updated 后 active 与 paused 始终不相交', () => {
    fc.assert(
      fc.property(
        agentIdsArb,
        agentIdsArb,
        agentsTripleArb,
        fc.nat({ max: 5 }),
        (initialActive, initialPaused, [added, paused, removed], rounds) => {
          // 前置条件：初始状态本身必须合法（active ∩ paused = ∅）
          if (new Set(initialActive).size !== initialActive.length) return true
          if (new Set(initialPaused).size !== initialPaused.length) return true
          const activeSetInit = new Set(initialActive)
          for (const id of initialPaused) {
            if (activeSetInit.has(id)) return true // 跳过不合法的初始状态
          }

          let state: TaskState = { active: initialActive, paused: initialPaused }

          for (let i = 0; i <= rounds; i++) {
            const event = makeAgentsUpdatedEvent({
              eventId: i + 1,
              ts: 1000 + i * 100,
              added,
              paused,
              removed,
            })
            state = applyAndMerge(event, state)

            // 不变量 1: 不相交
            const activeSet = new Set(state.active)
            for (const id of state.paused) {
              if (activeSet.has(id)) return false
            }

            // 不变量 2: 无重复
            if (new Set(state.active).size !== state.active.length) return false
            if (new Set(state.paused).size !== state.paused.length) return false
          }
          return true
        },
      ),
      { numRuns: 1000 },
    )
  })

  // 属性 2: removed 的 agent 不出现在 active 或 paused
  it('removed 的 agent 不出现在 active 或 paused 中', () => {
    fc.assert(
      fc.property(
        agentIdsArb,
        agentIdsArb,
        agentsTripleArb,
        (initialActive, initialPaused, [added, paused, removed]) => {
          let state: TaskState = { active: initialActive, paused: initialPaused }
          const event = makeAgentsUpdatedEvent({
            eventId: 1,
            ts: 1000,
            added,
            paused,
            removed,
          })
          state = applyAndMerge(event, state)

          const activeSet = new Set(state.active)
          const pausedSet = new Set(state.paused)
          for (const id of removed) {
            if (activeSet.has(id) || pausedSet.has(id)) return false
          }
          return true
        },
      ),
      { numRuns: 1000 },
    )
  })

  // 属性 3: added 的 agent 一定出现在 active
  it('added 的 agent 一定出现在 active 中', () => {
    fc.assert(
      fc.property(agentsTripleArb, ([added, _paused, _removed]) => {
        let state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused: _paused,
          removed: _removed,
        })
        state = applyAndMerge(event, state)

        const activeSet = new Set(state.active)
        for (const id of added) {
          if (!activeSet.has(id)) return false
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 4: paused 的 agent 不在 active 中
  it('paused 的 agent 不出现在 active 中', () => {
    fc.assert(
      fc.property(agentsTripleArb, ([_added, paused, _removed]) => {
        let state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added: _added,
          paused,
          removed: _removed,
        })
        state = applyAndMerge(event, state)

        const activeSet = new Set(state.active)
        for (const id of paused) {
          if (activeSet.has(id)) return false
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 5: added 同时之前 paused → add 生效后从 paused 清除
  it('added 的 agent 如果在 paused 中，则从 paused 清除', () => {
    fc.assert(
      fc.property(agentIdArb, (agentId) => {
        const state: TaskState = { active: [], paused: [agentId] }
        const event: TaskEvent = {
          id: 1,
          task_id: 'task-1',
          type: 'agents_updated',
          author_id: 'test',
          author_type: 'system',
          author_task_id: null,
          created_at: 1000,
          added: [agentId],
          paused: [],
          removed: [],
        }
        const next = applyAndMerge(event, state)

        if (!next.active.includes(agentId)) return false
        if (next.paused.includes(agentId)) return false
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 6: stage_changed add_agents 不重复添加
  it('stage_changed add_agents 不向 active 重复添加已存在的 agent', () => {
    fc.assert(
      fc.property(agentIdsArb, agentIdsArb, (existingActive, addAgents) => {
        const state: TaskState = { active: existingActive, paused: [] }
        const event = makeStageChangedEvent({
          eventId: 1,
          ts: 1000,
          oldStage: null,
          newStage: 'developing',
          addAgents,
        })
        const next = applyAndMerge(event, state)

        // 不变量：无重复 ID
        if (new Set(next.active).size !== next.active.length) return false

        // 所有原本在 active 中的 id 仍在 active 中
        for (const id of existingActive) {
          if (!next.active.includes(id)) return false
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 7: stage_changed add_agents 自动从 paused 清除
  it('stage_changed add_agents 自动从 paused 中清除', () => {
    fc.assert(
      fc.property(agentIdArb, (agentId) => {
        // agent 在 paused 中，stage_changed 同时 add_agents 了它
        const state: TaskState = { active: [], paused: [agentId] }
        const event = makeStageChangedEvent({
          eventId: 1,
          ts: 1000,
          oldStage: 'discussing',
          newStage: 'developing',
          addAgents: [agentId],
        })
        const next = applyAndMerge(event, state)

        if (!next.active.includes(agentId)) return false
        if (next.paused.includes(agentId)) return false
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 8: daemon ↔ webapp 交叉验证 — agents_updated 后结果一致
  it('daemon 和 webapp 的 agents_updated 投影结果一致', () => {
    fc.assert(
      fc.property(agentsTripleArb, ([added, paused, removed]) => {
        // 相同的初始状态
        const initialActive = ['a', 'b']
        const initialPaused: string[] = []

        // === daemon 侧 ===
        const daemonState: TaskState = { active: [...initialActive], paused: [...initialPaused] }
        const daemonEvent = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused,
          removed,
        })
        const daemonResult = applyAndMerge(daemonEvent, daemonState)

        // === webapp 侧 ===
        const webappTask: TaskConfig = {
          id: 'task-1',
          num: 1,
          repoId: '',
          title: '',
          status: 'open',
          agentIds: [...initialActive],
          pausedAgentIds: [...initialPaused],
          stage: null,
          lastEventId: null,
          parentId: null,
          relatedIds: [],
          createdAt: 0,
          updatedAt: 0,
          closedAt: null,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
        }
        // webapp 的 applyEvent 用相同的 TaskEvent 结构（类型兼容）
        const webappEvent = {
          ...daemonEvent,
          id: daemonEvent.id ?? 1,
          task_id: daemonEvent.task_id,
          author_task_id: daemonEvent.author_task_id ?? null,
        } as Parameters<typeof webappApplyEvent>[0]
        const webappResult = webappApplyEvent(webappEvent, webappTask)

        // 比较 active
        const daemonActive = new Set(daemonResult.active)
        const webappActive = new Set(webappResult.agentIds)
        if (daemonActive.size !== webappActive.size) return false
        for (const id of daemonActive) {
          if (!webappActive.has(id)) return false
        }

        // 比较 paused
        const daemonPaused = new Set(daemonResult.paused)
        const webappPaused = new Set(webappResult.pausedAgentIds ?? [])
        if (daemonPaused.size !== webappPaused.size) return false
        for (const id of daemonPaused) {
          if (!webappPaused.has(id)) return false
        }

        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 9: daemon ↔ webapp 交叉验证 — stage_changed（含 add_agents）
  it('daemon 和 webapp 的 stage_changed 投影结果一致', () => {
    fc.assert(
      fc.property(
        agentIdsArb,
        agentIdsArb,
        agentIdsArb,
        fc.oneof(
          fc.constant('discussing'),
          fc.constant('developing'),
          fc.constant('reviewing'),
          fc.constant('prmerge'),
          fc.constant('done'),
        ),
        (initialActive, initialPaused, addAgents, newStage) => {
          // 前置条件
          if (new Set(initialActive).size !== initialActive.length) return true
          if (new Set(initialPaused).size !== initialPaused.length) return true
          const activeInit = new Set(initialActive)
          for (const id of initialPaused) {
            if (activeInit.has(id)) return true
          }

          // === daemon 侧 ===
          const daemonState: TaskState = {
            active: [...initialActive],
            paused: [...initialPaused],
          }
          const daemonEvent = makeStageChangedEvent({
            eventId: 1,
            ts: 1000,
            oldStage: 'discussing',
            newStage,
            addAgents: addAgents.length > 0 ? addAgents : undefined,
          })
          const daemonResult = applyAndMerge(daemonEvent, daemonState)

          // === webapp 侧 ===
          const webappTask: TaskConfig = {
            id: 'task-1',
            num: 1,
            repoId: '',
            title: '',
            status: 'open',
            agentIds: [...initialActive],
            pausedAgentIds: [...initialPaused],
            stage: 'discussing',
            lastEventId: null,
            parentId: null,
            relatedIds: [],
            createdAt: 0,
            updatedAt: 0,
            closedAt: null,
            isRecurring: false,
            recurrenceRule: null,
            dtstart: null,
            nextRunAt: null,
            lastTriggeredAt: null,
            recurringAgentIds: [],
          }
          const webappEvent = {
            id: 1,
            task_id: 'task-1',
            type: 'stage_changed' as const,
            author_id: 'test',
            author_type: 'system' as const,
            author_task_id: null,
            created_at: 1000,
            old_stage: 'discussing',
            new_stage: newStage,
            add_agents: addAgents.length > 0 ? addAgents : undefined,
          }
          const webappResult = webappApplyEvent(webappEvent, webappTask)

          // 比较 active
          const daemonActive = new Set(daemonResult.active)
          const webappActive = new Set(webappResult.agentIds)
          if (daemonActive.size !== webappActive.size) return false
          for (const id of daemonActive) {
            if (!webappActive.has(id)) return false
          }

          // 比较 paused
          const daemonPaused = new Set(daemonResult.paused)
          const webappPaused = new Set(webappResult.pausedAgentIds ?? [])
          if (daemonPaused.size !== webappPaused.size) return false
          for (const id of daemonPaused) {
            if (!webappPaused.has(id)) return false
          }

          // 比较 stage
          if (webappResult.stage !== newStage) return false

          return true
        },
      ),
      { numRuns: 1000 },
    )
  })

  // 属性 10: 混合事件序列（agents_updated + stage_changed）daemon ↔ webapp 一致
  it('混合事件序列下 daemon 和 webapp 始终一致', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            agentsTripleArb.map(([added, paused, removed]) => ({
              kind: 'agents_updated' as const,
              added,
              paused,
              removed,
            })),
            agentIdsArb.map((addAgents) => ({
              kind: 'stage_changed' as const,
              addAgents,
            })),
          ),
          { minLength: 1, maxLength: 15 },
        ),
        (events) => {
          // 初始状态：空
          let daemonState: TaskState = { active: [], paused: [] }
          let webappTask: TaskConfig = {
            id: 'task-1',
            num: 1,
            repoId: '',
            title: '',
            status: 'open',
            agentIds: [],
            pausedAgentIds: [],
            stage: null,
            lastEventId: null,
            parentId: null,
            relatedIds: [],
            createdAt: 0,
            updatedAt: 0,
            closedAt: null,
            isRecurring: false,
            recurrenceRule: null,
            dtstart: null,
            nextRunAt: null,
            lastTriggeredAt: null,
            recurringAgentIds: [],
          }

          for (let i = 0; i < events.length; i++) {
            const e = events[i]

            if (e.kind === 'agents_updated') {
              const daemonEvent = makeAgentsUpdatedEvent({
                eventId: i + 1,
                ts: 1000 + i * 100,
                added: e.added,
                paused: e.paused,
                removed: e.removed,
              })
              daemonState = applyAndMerge(daemonEvent, daemonState)

              const webappEvent = {
                id: i + 1,
                task_id: 'task-1',
                type: 'agents_updated' as const,
                author_id: 'test',
                author_type: 'system' as const,
                author_task_id: null,
                created_at: 1000 + i * 100,
                added: e.added,
                paused: e.paused,
                removed: e.removed,
              }
              webappTask = webappApplyEvent(webappEvent, webappTask)
            } else {
              const daemonEvent = makeStageChangedEvent({
                eventId: i + 1,
                ts: 1000 + i * 100,
                oldStage: webappTask.stage,
                newStage: 'developing',
                addAgents: e.addAgents.length > 0 ? e.addAgents : undefined,
              })
              daemonState = applyAndMerge(daemonEvent, daemonState)

              const webappEvent = {
                id: i + 1,
                task_id: 'task-1',
                type: 'stage_changed' as const,
                author_id: 'test',
                author_type: 'system' as const,
                author_task_id: null,
                created_at: 1000 + i * 100,
                old_stage: webappTask.stage,
                new_stage: 'developing',
                add_agents: e.addAgents.length > 0 ? e.addAgents : undefined,
              }
              webappTask = webappApplyEvent(webappEvent, webappTask)
            }

            // 每步都验证一致
            const daemonActive = new Set(daemonState.active)
            const webappActive = new Set(webappTask.agentIds)
            if (daemonActive.size !== webappActive.size) return false
            for (const id of daemonActive) {
              if (!webappActive.has(id)) return false
            }

            const daemonPaused = new Set(daemonState.paused)
            const webappPaused = new Set(webappTask.pausedAgentIds ?? [])
            if (daemonPaused.size !== webappPaused.size) return false
            for (const id of daemonPaused) {
              if (!webappPaused.has(id)) return false
            }
          }

          return true
        },
      ),
      { numRuns: 200 },
    )
  })

  // 属性 11: 事件序列回放确定性
  it('同一事件序列应用两次结果一致（确定性）', () => {
    fc.assert(
      fc.property(
        fc.array(
          agentsTripleArb.map(([added, paused, removed]) => ({ added, paused, removed })),
          { minLength: 1, maxLength: 15 },
        ),
        (eventTriples) => {
          const initialState: TaskState = { active: [], paused: [] }

          const run = (start: TaskState): TaskState => {
            let current = start
            for (let i = 0; i < eventTriples.length; i++) {
              const { added, paused, removed } = eventTriples[i]
              const event = makeAgentsUpdatedEvent({
                eventId: i + 1,
                ts: 1000 + i * 100,
                added,
                paused,
                removed,
              })
              current = applyAndMerge(event, current)
            }
            return current
          }

          const r1 = run(initialState)
          const r2 = run(initialState)

          return (
            JSON.stringify(r1.active) === JSON.stringify(r2.active) &&
            JSON.stringify(r1.paused) === JSON.stringify(r2.paused)
          )
        },
      ),
      { numRuns: 200 },
    )
  })

  // ─── 重叠集合测试（added > paused > removed 优先级）────────────────────

  // 属性 12: 重叠集合下 active ∩ paused = ∅
  it('重叠集合下 active 与 paused 始终不相交', () => {
    fc.assert(
      fc.property(
        agentIdsArb,
        agentIdsArb,
        agentsTripleOverlapArb,
        (initialActive, initialPaused, [added, paused, removed]) => {
          // 前置条件：初始状态本身必须合法
          if (new Set(initialActive).size !== initialActive.length) return true
          if (new Set(initialPaused).size !== initialPaused.length) return true
          const activeSetInit = new Set(initialActive)
          for (const id of initialPaused) {
            if (activeSetInit.has(id)) return true
          }

          const state: TaskState = { active: [...initialActive], paused: [...initialPaused] }
          const event = makeAgentsUpdatedEvent({
            eventId: 1,
            ts: 1000,
            added,
            paused,
            removed,
          })
          const next = applyAndMerge(event, state)

          // 不变量 1: 不相交
          const activeSet = new Set(next.active)
          for (const id of next.paused) {
            if (activeSet.has(id)) return false
          }

          // 不变量 2: 无重复
          if (new Set(next.active).size !== next.active.length) return false
          if (new Set(next.paused).size !== next.paused.length) return false

          return true
        },
      ),
      { numRuns: 1000 },
    )
  })

  // 属性 13: 重叠集合下 added 的 agent 一定出现在 active 中
  it('重叠集合下 added 的 agent 一定出现在 active 中', () => {
    fc.assert(
      fc.property(agentsTripleOverlapArb, ([added, paused, removed]) => {
        const state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused,
          removed,
        })
        const next = applyAndMerge(event, state)

        const activeSet = new Set(next.active)
        const addedSet = new Set(added)
        // added 的 agent 一定在 active 中（不论是否同时在 paused 或 removed 中）
        for (const id of addedSet) {
          if (!activeSet.has(id)) return false
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 14: 重叠集合下 paused 的非 added agent 不在 active 中
  it('重叠集合下 paused 的非 added agent 不在 active 中', () => {
    fc.assert(
      fc.property(agentsTripleOverlapArb, ([added, paused, removed]) => {
        const state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused,
          removed,
        })
        const next = applyAndMerge(event, state)

        const activeSet = new Set(next.active)
        const addedSet = new Set(added)
        // paused 的 agent（不在 added 中）一定不在 active 中
        for (const id of paused) {
          if (!addedSet.has(id) && activeSet.has(id)) return false
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 15: 重叠集合下 removed 的非 added 非 paused agent 不在 active 或 paused
  it('重叠集合下 removed 的非 added 非 paused agent 被清除', () => {
    fc.assert(
      fc.property(agentsTripleOverlapArb, ([added, paused, removed]) => {
        const state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused,
          removed,
        })
        const next = applyAndMerge(event, state)

        const activeSet = new Set(next.active)
        const pausedSet = new Set(next.paused)
        const addedSet = new Set(added)
        const pausedInputSet = new Set(paused)
        // removed 的 agent（不在 added 且不在 paused 中）一定不在 active 或 paused 中
        for (const id of removed) {
          if (!addedSet.has(id) && !pausedInputSet.has(id)) {
            if (activeSet.has(id) || pausedSet.has(id)) return false
          }
        }
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 16: 重叠集合下 daemon ↔ webapp 交叉验证
  it('重叠集合下 daemon 和 webapp 的 agents_updated 投影结果一致', () => {
    fc.assert(
      fc.property(agentsTripleOverlapArb, ([added, paused, removed]) => {
        const initialActive = ['a', 'b']
        const initialPaused: string[] = []

        // === daemon 侧 ===
        const daemonState: TaskState = { active: [...initialActive], paused: [...initialPaused] }
        const daemonEvent = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added,
          paused,
          removed,
        })
        const daemonResult = applyAndMerge(daemonEvent, daemonState)

        // === webapp 侧 ===
        const webappTask: TaskConfig = {
          id: 'task-1',
          num: 1,
          repoId: '',
          title: '',
          status: 'open',
          agentIds: [...initialActive],
          pausedAgentIds: [...initialPaused],
          stage: null,
          lastEventId: null,
          parentId: null,
          relatedIds: [],
          createdAt: 0,
          updatedAt: 0,
          closedAt: null,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
        }
        const webappEvent = {
          ...daemonEvent,
          id: daemonEvent.id ?? 1,
          task_id: daemonEvent.task_id,
          author_task_id: daemonEvent.author_task_id ?? null,
        } as Parameters<typeof webappApplyEvent>[0]
        const webappResult = webappApplyEvent(webappEvent, webappTask)

        // 比较 active
        const daemonActive = new Set(daemonResult.active)
        const webappActive = new Set(webappResult.agentIds)
        if (daemonActive.size !== webappActive.size) return false
        for (const id of daemonActive) {
          if (!webappActive.has(id)) return false
        }

        // 比较 paused
        const daemonPaused = new Set(daemonResult.paused)
        const webappPaused = new Set(webappResult.pausedAgentIds ?? [])
        if (daemonPaused.size !== webappPaused.size) return false
        for (const id of daemonPaused) {
          if (!webappPaused.has(id)) return false
        }

        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 17: paused ∩ removed（非 added）→ agent 最终在 paused（paused 赢 removed）
  it('paused+removed 重叠（非 added）时 agent 最终在 paused 中', () => {
    fc.assert(
      fc.property(agentIdArb, (agentId) => {
        const state: TaskState = { active: [], paused: [] }
        const event = makeAgentsUpdatedEvent({
          eventId: 1,
          ts: 1000,
          added: [],
          paused: [agentId],
          removed: [agentId],
        })
        const next = applyAndMerge(event, state)

        // paused 赢 removed：agent 在 paused 中
        if (!next.paused.includes(agentId)) return false
        // agent 不在 active 中
        if (next.active.includes(agentId)) return false
        return true
      }),
      { numRuns: 1000 },
    )
  })

  // 属性 18: task_reopened 保留成员（daemon ↔ webapp 一致）
  it('task_reopened 保留所有 agents（daemon ↔ webapp 一致）', () => {
    fc.assert(
      fc.property(agentIdsArb, agentIdsArb, (initialActive, initialPaused) => {
        // 前置条件：初始状态合法
        if (new Set(initialActive).size !== initialActive.length) return true
        if (new Set(initialPaused).size !== initialPaused.length) return true
        const activeInit = new Set(initialActive)
        for (const id of initialPaused) {
          if (activeInit.has(id)) return true
        }

        // === daemon 侧 ===
        const daemonState: TaskState = {
          active: [...initialActive],
          paused: [...initialPaused],
        }
        const daemonEvent: TaskEvent = {
          id: 1,
          task_id: 'task-1',
          type: 'task_reopened',
          author_id: 'test',
          author_type: 'system',
          author_task_id: null,
          created_at: 1000,
        }
        // 直接获取 daemon 投影 patch，验证 status/closedAt（applyAndMerge 只合并 agents）
        const daemonPatch = applyEventToTask(daemonEvent, toDbRow(daemonState))
        if (daemonPatch.status !== 'open') return false
        if (daemonPatch.closedAt !== null) return false
        const daemonResult = applyAndMerge(daemonEvent, daemonState)

        // === webapp 侧 ===
        const webappTask: TaskConfig = {
          id: 'task-1',
          num: 1,
          repoId: '',
          title: '',
          status: 'closed',
          agentIds: [...initialActive],
          pausedAgentIds: [...initialPaused],
          stage: null,
          lastEventId: null,
          parentId: null,
          relatedIds: [],
          createdAt: 0,
          updatedAt: 0,
          closedAt: 999,
          isRecurring: false,
          recurrenceRule: null,
          dtstart: null,
          nextRunAt: null,
          lastTriggeredAt: null,
          recurringAgentIds: [],
        }
        const webappEvent = {
          id: 1,
          task_id: 'task-1',
          type: 'task_reopened' as const,
          author_id: 'test',
          author_type: 'system' as const,
          author_task_id: null,
          created_at: 1000,
        }
        const webappResult = webappApplyEvent(webappEvent, webappTask)

        // 验证 daemon 侧保留 agents
        if (daemonResult.active.join() !== initialActive.join()) return false
        if (daemonResult.paused.join() !== initialPaused.join()) return false

        // 验证 webapp 侧保留 agents
        if (webappResult.agentIds.join() !== initialActive.join()) return false
        if ((webappResult.pausedAgentIds ?? []).join() !== initialPaused.join()) return false

        // 验证 daemon ↔ webapp 一致
        const daemonActive = new Set(daemonResult.active)
        const webappActive = new Set(webappResult.agentIds)
        if (daemonActive.size !== webappActive.size) return false

        const daemonPaused = new Set(daemonResult.paused)
        const webappPaused = new Set(webappResult.pausedAgentIds ?? [])
        if (daemonPaused.size !== webappPaused.size) return false

        // 验证 status 和 closedAt
        if (webappResult.status !== 'open') return false
        if (webappResult.closedAt !== null) return false

        return true
      }),
      { numRuns: 1000 },
    )
  })
})
