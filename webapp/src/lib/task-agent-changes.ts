/**
 * 待发送成员/职责指令的集合语义。
 *
 * server 的 task/updateAgents 与 comment/create 的 agentChanges 约束：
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
