/**
 * TaskDetailSettings — 任务详情页主体（/home/tasks/:id/edit）
 *
 * 按任务状态自适应：
 * - 待办（开放且无 Agent）：定义可编辑（标题 / 描述 / 代码库 / 重复任务），卡内「保存」。
 * - 进行中（开放且有 Agent）：标题可在编辑态修改；其余定义只读。
 * - 已关闭：全部只读（重新打开在任务对话输入栏）。
 * 操作区（负责人 / 关注 / 置顶 / 父任务）与危险区在定义卡之外；任务记录在页脚。
 *
 * 本文件只做编排：定义卡、操作卡、记录卡、危险区各自由 task-detail-* 子组件承载。
 */
import { Check, Copy } from 'lucide-react'
import { TaskCredentialCard } from '@/components/tasks/task-credential-card.js'
import { TaskDetailDangerSection } from '@/components/tasks/task-detail-danger-section.js'
import { TaskDetailDefinitionCard } from '@/components/tasks/task-detail-definition-card.js'
import { TaskDetailOperationCard } from '@/components/tasks/task-detail-operation-card.js'
import { LabelValue, Separator } from '@/components/tasks/task-detail-rows.js'
import { Button, FormCard } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import type { TaskConfig } from '@/lib/schemas/task-events'
import { type TaskActivityCounts, taskLifecycle } from '@/lib/task-state'
import type { AgentConfig } from '@/services/agent-store'
import type { RepoConfig } from '@/services/repo-store'
import type { TeamConfig } from '@/services/team-store.js'
import { linkActionTarget, openLinkContextMenu } from '@/utils/link-context-menu'
import { formatDateTime } from '@/utils/time-format'

interface TaskDetailSettingsProps {
  task: TaskConfig
  repoName?: string | null
  repos: RepoConfig[]
  teams: TeamConfig[]
  agents: AgentConfig[]
  /** 代码库是否可更换（仅「从未开始」）；由页面按会话事实计算。 */
  repoEditable: boolean
  /** 会话状态加载中，代码库行不可点。 */
  repoLoading: boolean
  /** 代码库只读原因；展示为 ⓘ，点击 toast。 */
  repoLockReason?: string
  /** 评论 / 事件计数；事件未加载完成时为 null。 */
  activity: TaskActivityCounts | null
  /** 本页发起「永久关闭」时置为 true，关闭失败置回 false；用于抑制通用状态提示。 */
  onPermanentCloseChange?: (active: boolean) => void
}

export function TaskDetailSettings({
  task,
  repoName,
  repos,
  teams,
  agents,
  repoEditable,
  repoLoading,
  repoLockReason,
  activity,
  onPermanentCloseChange,
}: TaskDetailSettingsProps) {
  const lifecycle = taskLifecycle(task)
  const isClosed = lifecycle === 'closed'
  const isRunning = lifecycle === 'running'
  const isPending = lifecycle === 'pending'

  const { copy, copied } = useClipboard()
  const sourceKey = task.externalSourceKey ?? null
  const sourceIsHttp =
    sourceKey !== null && (sourceKey.startsWith('http://') || sourceKey.startsWith('https://'))
  const activityText = activity
    ? `${activity.comments} 条评论 · ${activity.events} 个事件`
    : '— 条评论 · — 个事件'

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex-1 overflow-auto bg-muted/30 pb-6">
        <TaskDetailDefinitionCard
          task={task}
          repoName={repoName}
          repos={repos}
          teams={teams}
          agents={agents}
          repoEditable={repoEditable}
          repoLoading={repoLoading}
          repoLockReason={repoLockReason}
          isPending={isPending}
          isClosed={isClosed}
          copy={copy}
          copied={copied}
        />

        {/* 任务凭证：独立卡片，卡内动作即时生效，位于定义卡与操作卡之间。
            POC（v63 §5.3）：所有状态都显示，待办也可管理——卡里就是全部授权，不再隐藏。 */}
        <TaskCredentialCard
          taskId={task.id}
          teamId={task.teamId}
          closed={isClosed}
          canEdit={!isClosed}
          canAdd={!isClosed}
        />

        <TaskDetailOperationCard task={task} isClosed={isClosed} isRunning={isRunning} />

        {/* 任务记录 */}
        <FormCard className="mt-5">
          {sourceKey !== null && (
            <>
              <LabelValue
                label="来源"
                value={
                  sourceIsHttp ? (
                    <a
                      href={sourceKey}
                      target="_blank"
                      rel="noreferrer"
                      onContextMenu={(event) =>
                        openLinkContextMenu(event, linkActionTarget(sourceKey, sourceKey))
                      }
                      className="text-primary"
                    >
                      {sourceKey}
                    </a>
                  ) : (
                    <span className="font-mono">{sourceKey}</span>
                  )
                }
                action={
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="复制来源"
                    onClick={() => void copy(sourceKey)}
                  >
                    {copied ? <Check size={14} /> : <Copy size={14} />}
                  </Button>
                }
              />
              <Separator />
            </>
          )}
          <LabelValue label="评论 / 事件" value={activityText} />
          <Separator />
          <LabelValue label="创建于" value={formatDateTime(task.createdAt)} />
          <Separator />
          <LabelValue label="更新于" value={formatDateTime(task.updatedAt)} />
        </FormCard>

        <TaskDetailDangerSection
          task={task}
          isClosed={isClosed}
          isRunning={isRunning}
          onPermanentCloseChange={onPermanentCloseChange}
        />
      </div>
    </div>
  )
}
