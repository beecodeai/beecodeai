/**
 * v5 → v6 数据导入的纯转换函数。
 *
 * v5 是 daemon 单机架构（snake_case 宽表），v6 是 Server 中心化架构
 * （camelCase 规范表）。所有映射规则以 docs/proposals/beecodeai_509-v5-data-import.md 为准；
 * 源数据出现规则未覆盖的值时一律抛错，不静默转换或丢弃。
 */

const V6_WORKFLOW_STAGES = new Set(['discussing', 'developing', 'reviewing', 'acceptance', 'done'])

const IMPORTABLE_EVENT_TYPES = new Set([
  'comment',
  'agents_updated',
  'tasks_linked',
  'task_closed',
  'task_created',
  'workflow_action',
  'task_triggered',
  'task_reopened',
])

/** v5 task_events.type 中 v6 保留的类型。 */
export function isImportableEventType(type: string): boolean {
  return IMPORTABLE_EVENT_TYPES.has(type)
}

const DROPPED_EVENT_TYPES = new Set(['stage_changed'])

/** 仅显式拍板可丢弃的事件类型（stage_changed，#509 Boss 决策）。 */
export function isDroppedEventType(type: string): boolean {
  return DROPPED_EVENT_TYPES.has(type)
}

/** 未知事件类型：既不可导入也未拍板丢弃，导入必须抛错暴露，禁止静默 skip。 */
export function isUnknownEventType(type: string): boolean {
  return !IMPORTABLE_EVENT_TYPES.has(type) && !DROPPED_EVENT_TYPES.has(type)
}

/**
 * v6 读取侧（taskEventAuthor）要求：human/system 事件 authorId/authorTaskId 为 NULL，
 * agent 事件两者非空。v5 的 human author_id（''/boss 等）与缺失的 author_task_id 在此修整。
 */
export function normalizeEventAuthor(
  authorType: string,
  authorId: string | null,
  authorTaskId: string | null,
  fallbackTaskId: string,
): { authorId: string | null; authorTaskId: string | null } {
  if (authorType === 'human' || authorType === 'system')
    return { authorId: null, authorTaskId: null }
  if (authorType === 'agent') {
    if (authorId === null || authorId === '') throw new Error(`Agent event without author id`)
    const taskId = authorTaskId && authorTaskId !== '' ? authorTaskId : fallbackTaskId
    return { authorId, authorTaskId: taskId }
  }
  throw new Error(`Unknown task event author type: ${authorType}`)
}

interface V5AgentChange {
  action: string
  agent_id?: string
  from_status?: string
  to_status?: string
  role?: string
  from_agent_id?: string | null
  to_agent_id?: string | null
  [key: string]: unknown
}

const CHANGE_KEY_RENAMES: Record<string, string> = {
  agent_id: 'agentId',
  from_status: 'fromStatus',
  to_status: 'toStatus',
  from_agent_id: 'fromAgentId',
  to_agent_id: 'toAgentId',
}

function camelizeChange(change: V5AgentChange): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(change)) {
    if (key === 'action') continue
    result[CHANGE_KEY_RENAMES[key] ?? key] = value
  }
  return { action: change.action, ...result }
}

function parseJsonArray(value: string, column: string): unknown[] {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed)) throw new Error(`${column} is not a JSON array: ${value}`)
  return parsed
}

/** v6 agents_updated 事件用单列 agentChanges JSON 承载变更，替代 v5 的四列。 */
export function buildAgentChanges(
  changesJson: string | null,
  added: string | null,
  removed: string | null,
  paused: string | null,
): string {
  if (changesJson !== null && changesJson !== '') {
    const changes = parseJsonArray(changesJson, 'changes_json').map((change) => {
      if (
        typeof change !== 'object' ||
        change === null ||
        typeof (change as V5AgentChange).action !== 'string'
      )
        throw new Error(`Invalid changes_json entry: ${JSON.stringify(change)}`)
      return camelizeChange(change as V5AgentChange)
    })
    return JSON.stringify(changes)
  }
  const addedIds = added && added !== '' ? (parseJsonArray(added, 'agents_added') as string[]) : []
  const removedIds =
    removed && removed !== '' ? (parseJsonArray(removed, 'agents_removed') as string[]) : []
  const pausedIds =
    paused && paused !== '' ? (parseJsonArray(paused, 'agents_paused') as string[]) : []
  const changes: Array<Record<string, unknown>> = []
  for (const agentId of addedIds) changes.push({ action: 'assign_agent', agentId })
  for (const agentId of removedIds)
    changes.push({ action: 'remove_agent', agentId, fromStatus: 'active' })
  for (const agentId of pausedIds)
    changes.push({ action: 'pause_agent', agentId, fromStatus: 'active', toStatus: 'paused' })
  return JSON.stringify(changes)
}

/** workflowStage 合成：workflow_stage → legacy stage → 按 status 推导。 */
export function resolveWorkflowStage(
  workflowStage: string | null,
  stage: string | null,
  status: string,
): string {
  const candidate =
    workflowStage && workflowStage !== ''
      ? workflowStage
      : stage && stage !== ''
        ? stage
        : status === 'closed'
          ? 'done'
          : status === 'open'
            ? 'discussing'
            : null
  if (candidate === 'proposed') return 'discussing'
  if (candidate === null || !V6_WORKFLOW_STAGES.has(candidate))
    throw new Error(
      `Unmappable workflow stage: workflow_stage=${workflowStage} stage=${stage} status=${status}`,
    )
  return candidate
}

/** V5 事件中的已删除 proposed 阶段并入 discussing；NULL 保持 NULL。 */
export function mapWorkflowEventStage(stage: string | null): string | null {
  if (stage === null) return null
  const mapped = stage === 'proposed' ? 'discussing' : stage
  if (!V6_WORKFLOW_STAGES.has(mapped)) throw new Error(`Unmappable workflow event stage: ${stage}`)
  return mapped
}

/** v5 的 test repo 即 v6 的 systemTest。 */
export function mapRepoType(repoType: string): 'git' | 'local_path' | 'systemTest' {
  if (repoType === 'git' || repoType === 'local_path') return repoType
  if (repoType === 'test') return 'systemTest'
  throw new Error(`Unknown v5 repo type: ${repoType}`)
}

const V6_ENDED_REASONS = new Set([
  'task_lifecycle',
  'agent_paused',
  'close',
  'abandon',
  'computer_deleted',
])

/** v5 的 ended_reason 值域：NULL=未结束、closed=正常关闭、failed=启动失败、abandoned=废弃；
 * v6 失败事实由 lastStatus='failed' 承载，reason 映射到 abandon。 */
const V5_ENDED_REASON_MAP: Record<string, string> = {
  abandoned: 'abandon',
  closed: 'close',
  failed: 'abandon',
}

export function mapEndedReason(reason: string | null): string | null {
  if (reason === null || reason === '') return null
  const mapped = V5_ENDED_REASON_MAP[reason] ?? (V6_ENDED_REASONS.has(reason) ? reason : undefined)
  if (mapped === undefined) throw new Error(`Unknown v5 ended reason: ${reason}`)
  return mapped
}
