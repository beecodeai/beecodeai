/**
 * 电脑详情 — 资源状态区块
 *
 * 人话结论已在页面顶部的 StatusBanner；本区块保留可读的关键指标
 * （压力 / 限额 / 磁盘 / 温度）与会话、Heavy 任务列表。
 */

import { Cpu, Gauge, Layers, Server } from 'lucide-react'
import { formatTaskReference } from '@/lib/display-labels'
import type { ComputerResource } from '@/lib/schemas/computers-api'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { HeavyResourceRow } from './heavy-resource-row'
import { InfoRow, PsiPill } from './overview'
import { btrfsHealthSummary, formatBytes, formatCores, sortSessions } from './resource-format'
import { SessionResourceRow } from './session-resource-row'

export function ResourceSection({
  resource,
  closingSessionId,
  onOpenSession,
  onCloseSession,
}: {
  resource: ComputerResource
  closingSessionId: number | null
  onOpenSession(taskId: number, sessionId: number): void
  onCloseSession(sessionId: number): void
}) {
  const sessions = sortSessions(resource.sessions)
  const tasks = useTaskStore((state) => state.taskById)
  const agents = useAgentStore((state) => state.agents)
  const repos = useRepoStore((state) => state.repos)
  return (
    <div>
      <p className="sr-only">进行中对话 {resource.activeSessionCount}</p>
      <div className="divide-y divide-border">
        <div className="flex items-center gap-3 px-4 py-3">
          <Gauge size={18} className="text-muted-foreground" />
          <span className="text-[15px] text-foreground/70">系统压力</span>
          {resource.isolation === 'cgroup' ? (
            <div className="ml-auto flex gap-3">
              <PsiPill label="内存" level={resource.guard.psi.memory} />
              <PsiPill label="IO" level={resource.guard.psi.io} />
            </div>
          ) : (
            <span className="ml-auto text-sm text-muted-foreground">
              未启用资源隔离，无法统计会话资源压力
            </span>
          )}
        </div>
        <InfoRow
          icon={Cpu}
          label="限额"
          value={
            resource.isolation === 'cgroup'
              ? 'CPU ' +
                formatCores(resource.guard.limits.cpuCores) +
                ' 核 · 内存上限 ' +
                formatBytes(resource.guard.limits.memoryHighBytes)
              : '未启用资源隔离，无强制限额'
          }
        />
        <InfoRow
          icon={Server}
          label="磁盘"
          value={
            resource.disk.status === 'unavailable'
              ? '不可读取'
              : `${Math.round(resource.disk.usedPercent)}% 已用 · 可用 ${formatBytes(resource.disk.availableBytes)}`
          }
        />
        <InfoRow icon={Layers} label="文件系统" value={btrfsHealthSummary(resource.btrfs.health)} />
        <InfoRow icon={Layers} label="进行中对话" value={String(resource.activeSessionCount)} />
      </div>

      <h2 className="px-4 pt-5 pb-1 text-sm font-medium text-muted-foreground">
        对话 · {sessions.length} 个
      </h2>
      {sessions.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有进行中的对话</p>
      ) : (
        <div className="divide-y divide-border">
          {sessions.map((session) => {
            const task = tasks[session.taskId]
            const repoName = task ? repos.find((repo) => repo.id === task.repoId)?.name : undefined
            const agentName = agents.find((agent) => agent.id === session.agentId)?.name
            return (
              <SessionResourceRow
                key={session.sessionId}
                session={session}
                taskTitle={task?.title}
                taskReference={formatTaskReference(session.taskId, repoName)}
                agentName={agentName}
                closing={closingSessionId === session.sessionId}
                onClick={() => onOpenSession(session.taskId, session.sessionId)}
                onClose={() => onCloseSession(session.sessionId)}
              />
            )
          })}
        </div>
      )}

      {resource.isolation === 'cgroup' && (
        <>
          <h2 className="px-4 pt-5 pb-1 text-sm font-medium text-muted-foreground">
            重负载任务 · {resource.heavyWorkloads.length} 个
          </h2>
          {resource.heavyWorkloads.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-muted-foreground">当前没有重负载任务</p>
          ) : (
            <div className="divide-y divide-border">
              {resource.heavyWorkloads.map((workload) => (
                <HeavyResourceRow key={workload.name} workload={workload} />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
