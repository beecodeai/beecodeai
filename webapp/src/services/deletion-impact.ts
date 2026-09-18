import type { TaskConfig } from '@/lib/schemas/task-events'
import type { AgentConfig } from './agent-store'
import type { RepoConfig } from './repo-store'

function openTasks(tasks: TaskConfig[]) {
  return tasks.filter((task) => task.status === 'open')
}

function taskReferencesAgent(task: TaskConfig, agentId: number) {
  return (
    task.agentIds.includes(agentId) ||
    task.pausedAgentIds.includes(agentId) ||
    task.executorAgentId === agentId ||
    task.reviewerAgentId === agentId ||
    task.recurringAgentIds.includes(agentId)
  )
}

export function tasksAffectedByAgent(agentId: number, tasks: TaskConfig[]) {
  return openTasks(tasks)
    .filter((task) => taskReferencesAgent(task, agentId))
    .map((task) => ({
      id: task.id,
      name: task.title,
      note:
        task.isRecurring &&
        task.recurringAgentIds.includes(agentId) &&
        task.recurringAgentIds.every((id) => id === agentId)
          ? '删除后停止重复运行'
          : undefined,
    }))
}

export function agentsAffectedByProvider(providerId: number, agents: AgentConfig[]) {
  return agents
    .filter((agent) => agent.providerId === providerId)
    .map((agent) => ({ id: agent.id, name: agent.name }))
}

/** 保存 Provider 后，引用了「被移除模型」的 Agent（modelId 已不在新模型列表）。 */
export function agentsAffectedByRemovedModels(
  providerId: number,
  removedModelIds: string[],
  agents: AgentConfig[],
) {
  const removed = new Set(removedModelIds)
  return agents
    .filter(
      (agent) =>
        agent.providerId === providerId && agent.modelId !== null && removed.has(agent.modelId),
    )
    .map((agent) => ({ id: agent.id, name: agent.name, note: `将失效：${agent.modelId}` }))
}

export function credentialImpact(
  credentialId: number,
  ownerRepoId: number | null,
  repos: RepoConfig[],
  tasks: TaskConfig[],
) {
  const toItem = (repo: RepoConfig) => ({ id: repo.id, name: repo.name })
  return {
    owner: repos.filter((repo) => repo.deletedAt === null && repo.id === ownerRepoId).map(toItem),
    tasks: openTasks(tasks)
      .filter((task) => task.credentialIds?.includes(credentialId))
      .map((task) => ({ id: task.id, name: task.title })),
  }
}

export function tasksAffectedByRepo(repoId: number, tasks: TaskConfig[]) {
  return openTasks(tasks)
    .filter((task) => task.repoId === repoId)
    .map((task) => ({ id: task.id, name: task.title }))
}

export function computerImpact(
  computerId: number,
  agents: AgentConfig[],
  repos: RepoConfig[],
  tasks: TaskConfig[],
) {
  const affectedAgents = agents.filter((agent) => agent.computerId === computerId)
  const agentIds = new Set(affectedAgents.map((agent) => agent.id))
  const affectedRepos = repos.filter(
    (repo) => repo.deletedAt === null && repo.computerId === computerId,
  )
  const repoIds = new Set(affectedRepos.map((repo) => repo.id))
  const recurringStops = (task: TaskConfig) =>
    task.isRecurring &&
    task.recurringAgentIds.length > 0 &&
    task.recurringAgentIds.every((agentId) => agentIds.has(agentId))
  return {
    agents: affectedAgents.map((agent) => ({ id: agent.id, name: agent.name })),
    repos: affectedRepos.map((repo) => ({ id: repo.id, name: repo.name })),
    tasks: openTasks(tasks)
      .filter(
        (task) =>
          repoIds.has(task.repoId) ||
          [...agentIds].some((agentId) => taskReferencesAgent(task, agentId)),
      )
      .map((task) => ({
        id: task.id,
        name: task.title,
        note: recurringStops(task) ? '删除后停止重复运行' : undefined,
      })),
  }
}
