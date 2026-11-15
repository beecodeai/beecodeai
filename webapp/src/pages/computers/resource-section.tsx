/**
 * 电脑详情 — 资源状态区块
 *
 * 顶部资源卡：压力 / CPU / 内存 / 隔离 / 磁盘 / 路径 / 文件系统 / 元数据 / 对话数；
 * 技术明细默认展示、不折叠；超宽文字单行横向滚动，不折行、不截断。
 */

import { Cpu, Gauge, HardDrive, Layers, MemoryStick, Shield, Trash2, Users } from 'lucide-react'
import { formatTaskReferenceFor } from '@/lib/display-labels'
import type { ComputerResource } from '@/lib/schemas/computers-api'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { HeavyResourceRow } from './heavy-resource-row'
import { InfoRow, PsiPill } from './overview'
import {
  cpuLimitText,
  filesystemView,
  formatBytes,
  isolationLabel,
  memoryLimitText,
  sortSessions,
  taskCleanupView,
  usageTextColor,
} from './resource-format'
import { SessionResourceRow } from './session-resource-row'

export function ResourceSection({
  resource,
  platform,
  closingSessionId,
  onOpenSession,
  onCloseSession,
}: {
  resource: ComputerResource
  /** 电脑平台；只有明确为 android 时才隐藏磁盘路径（加载中/null 按桌面处理）。 */
  platform?: string | null
  closingSessionId: number | null
  onOpenSession(taskId: number, sessionId: number): void
  onCloseSession(sessionId: number): void
}) {
  const sessions = sortSessions(resource.sessions)
  const tasks = useTaskStore((state) => state.taskById)
  const agents = useAgentStore((state) => state.agents)
  const repos = useRepoStore((state) => state.repos)
  const filesystem = filesystemView(resource.btrfs.health)
  const disk = resource.disk
  const diskValue =
    disk.status === 'unavailable'
      ? `不可读取 · ${disk.error}`
      : `已用 ${formatBytes(disk.usedBytes)} / 共 ${formatBytes(disk.totalBytes)}（${disk.usedPercent}%）`
  const diskTone =
    disk.status === 'unavailable'
      ? 'text-destructive'
      : usageTextColor(disk.usedPercent, disk.warningPercent, disk.blockPercent)
  const cleanup = resource.taskCleanup ? taskCleanupView(resource.taskCleanup) : null
  const metadataTone =
    filesystem.metadataLevel === 'warning'
      ? 'text-yellow-600'
      : filesystem.metadataLevel === 'critical'
        ? 'text-destructive'
        : undefined

  return (
    <div>
      <p className="sr-only">进行中对话 {resource.activeSessionCount}</p>
      <div className="divide-y divide-border">
        <div className="flex items-center gap-3 px-4 py-3">
          <Gauge size={18} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-[15px] text-foreground/70">系统压力</span>
          {resource.isolation === 'cgroup' ? (
            <div className="ml-auto flex min-w-0 gap-3 overflow-x-auto">
              <PsiPill label="内存" level={resource.guard.psi.memory} />
              <PsiPill label="IO" level={resource.guard.psi.io} />
            </div>
          ) : (
            <span className="ml-auto min-w-0 text-scroll text-right text-sm text-muted-foreground">
              未启用资源隔离，无法统计会话资源压力
            </span>
          )}
        </div>
        <InfoRow icon={Cpu} label="CPU" value={cpuLimitText(resource)} />
        <InfoRow icon={MemoryStick} label="内存" value={memoryLimitText(resource)} />
        <InfoRow
          icon={Shield}
          label="资源隔离"
          value={isolationLabel(resource.isolation, resource.fallbackReason)}
          mono={false}
        />
        <InfoRow icon={HardDrive} label="磁盘" value={diskValue} className={diskTone} />
        {platform !== 'android' && (
          <InfoRow
            icon={HardDrive}
            label="磁盘路径"
            value={resource.disk.path || '—'}
            align="left"
          />
        )}
        <InfoRow
          icon={Layers}
          label="文件系统"
          value={filesystem.filesystem}
          className={
            resource.btrfs.health.status === 'unavailable' ? 'text-destructive' : undefined
          }
          mono={false}
        />
        {filesystem.metadata !== null && (
          <InfoRow
            icon={Layers}
            label="元数据"
            value={filesystem.metadata}
            className={metadataTone}
            mono={false}
          />
        )}
        {cleanup && (
          <InfoRow
            icon={Trash2}
            label="任务目录清理"
            value={cleanup.value}
            className={cleanup.warning ? 'text-destructive' : undefined}
            mono={false}
            description={cleanup.reason}
          />
        )}
        <InfoRow icon={Users} label="进行中对话" value={String(resource.activeSessionCount)} />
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
            const repoName =
              task && task.repoId !== null
                ? repos.find((repo) => repo.id === task.repoId)?.name
                : undefined
            const agentName = agents.find((agent) => agent.id === session.agentId)?.name
            return (
              <SessionResourceRow
                key={session.sessionId}
                session={session}
                taskTitle={task?.title}
                taskReference={
                  task ? formatTaskReferenceFor(task, repoName) : `未知代码库#${session.taskId}`
                }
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
