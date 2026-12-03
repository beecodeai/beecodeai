/**
 * 待发送成员/职责指令的集合语义。
 *
 * server 的 comment/create agentChanges 约束：
 * 同一 Agent 只能有一个成员动作，同一角色只能有一条 assign_role。
 */
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'

type TaskRole = Extract<TaskAgentChange, { action: 'assign_role' }>['role']

export function agentChangesEqual(left: TaskAgentChange, right: TaskAgentChange): boolean {
  if (left.action !== right.action) return false
  if (left.action === 'assign_role' && right.action === 'assign_role')
    return left.role === right.role && left.toAgentId === right.toAgentId
  return (
    left.action !== 'assign_role' &&
    right.action !== 'assign_role' &&
    left.agentId === right.agentId
  )
}

/** 是否与 change 互斥（同角色或同成员动作），追加时需要移除 */
export function agentChangeConflictsWith(item: TaskAgentChange, change: TaskAgentChange): boolean {
  if (agentChangesEqual(item, change)) return false
  if (item.action === 'assign_role' && change.action === 'assign_role')
    return item.role === change.role
  if (item.action !== 'assign_role' && change.action !== 'assign_role')
    return item.agentId === change.agentId
  return false
}

/** 为草稿中已 @ 的 Agent 独立暂存/取消一个角色。 */
export function toggleMentionedAgentRole(
  changes: TaskAgentChange[],
  agentId: number,
  role: TaskRole,
): TaskAgentChange[] {
  const change: TaskAgentChange = { action: 'assign_role', role, toAgentId: agentId }
  if (changes.some((item) => agentChangesEqual(item, change)))
    return changes.filter((item) => !agentChangesEqual(item, change))
  return [...changes.filter((item) => !agentChangeConflictsWith(item, change)), change]
}

/** 正文 @ 的顺序就是分配顺序；显式角色指令保留，重复的 assign_agent 去掉。 */
export function mergeMentionedAgentChanges(
  mentioned: number[],
  explicit: TaskAgentChange[],
): TaskAgentChange[] {
  const mentionedIds = new Set(mentioned)
  return [
    ...mentioned.map((agentId) => ({ action: 'assign_agent' as const, agentId })),
    ...explicit.filter(
      (change) => change.action !== 'assign_agent' || !mentionedIds.has(change.agentId),
    ),
  ]
}

/** 正文删掉 @ 之后，只针对这个人的角色指令要一起收回（已在任务里的成员保持不变）。 */
export function pruneOrphanRoleChanges(
  changes: TaskAgentChange[],
  mentioned: number[],
  memberAgentIds: number[],
): TaskAgentChange[] {
  const mentionedIds = new Set(mentioned)
  const members = new Set(memberAgentIds)
  return changes.filter(
    (change) =>
      change.action !== 'assign_role' ||
      members.has(change.toAgentId) ||
      mentionedIds.has(change.toAgentId),
  )
}

/** 同一批 @ 的智能体：顺序与内容都一样就算相同，避免轮询产生无意义的重渲染。 */
export function sameAgentIds(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index])
}
