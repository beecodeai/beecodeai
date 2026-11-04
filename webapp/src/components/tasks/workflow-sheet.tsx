import { Check, Trash2 } from 'lucide-react'
import { WorkflowStageIcon } from '@/components/tasks/workflow-stage-icon.js'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer.js'
import {
  type AnyWorkflowStage,
  getBossWorkflowActions,
  WORKFLOW_STAGE_LABELS,
  WORKFLOW_STAGES,
  type WorkflowAction,
  workflowActionLabel,
} from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils.js'

const DANGER_ACTIONS: readonly WorkflowAction[] = ['reject', 'rediscuss', 'end']
const SECONDARY_ACTIONS: readonly WorkflowAction[] = ['enter-privileged', 'exit-privileged']

/** 流程动作的按钮规格：主（实心）/ 危险（浅红）/ 次要（描边）。 */
function workflowActionVariant(action: WorkflowAction): 'primary' | 'danger' | 'secondary' {
  if (DANGER_ACTIONS.includes(action)) return 'danger'
  if (SECONDARY_ACTIONS.includes(action)) return 'secondary'
  return 'primary'
}

interface WorkflowSheetProps {
  open: boolean
  currentStage: AnyWorkflowStage
  privilegedMode: boolean
  /** 当前用户能否执行负责人动作：本人是负责人，或负责人为空且本人是创建人。 */
  canUseOwnerActions: boolean
  selectedAction: WorkflowAction | null
  onClose: () => void
  onSelect: (action: WorkflowAction | null) => void
  /** 面板关闭后回调（用于把焦点交还输入框，保证 Ctrl/⌘+Enter 仍可用）。 */
  onAfterClose?: () => void
  /**
   * 自动跟进开关；不传表示整块不渲染。
   * canEnable=false 时只允许关闭：未开启不渲染，已开启显示「关闭」。
   */
  autoFollowUp?: { enabled: boolean; pending?: boolean; canEnable: boolean }
  onToggleAutoFollowUp?: (enabled: boolean) => void
}

export function WorkflowSheet({
  open,
  currentStage,
  privilegedMode,
  canUseOwnerActions,
  selectedAction,
  onClose,
  onSelect,
  onAfterClose,
  autoFollowUp,
  onToggleAutoFollowUp,
}: WorkflowSheetProps) {
  // 只读 legacy reviewing（closed 遗留）不在 4 阶段里：indexOf = -1，不参与高亮。
  const currentIndex = (WORKFLOW_STAGES as readonly string[]).indexOf(currentStage)
  // 按钮始终显示（含特权开关），没权限时置灰；不可点的原因统一用一句说明。
  const actions = getBossWorkflowActions(currentStage, privilegedMode, true)

  const select = (action: WorkflowAction | null) => {
    onSelect(action)
    onClose()
  }

  return (
    <Drawer open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DrawerContent
        onCloseAutoFocus={(event) => {
          // 默认会把焦点还给打开前的元素，导致输入框收不到 Ctrl/⌘+Enter；
          // 这里改由调用方把焦点交还编辑器。
          event.preventDefault()
          onAfterClose?.()
        }}
      >
        <DrawerHeader className="pb-3">
          <DrawerTitle className="text-center">任务流程</DrawerTitle>
          <DrawerDescription className="sr-only">
            查看四阶段进度并选择当前可执行的流程操作
          </DrawerDescription>
        </DrawerHeader>

        <div className="px-4 pb-6 overflow-y-auto">
          {currentIndex === -1 && (
            <p className="mb-2 text-center text-[12px] text-slate-400">
              历史阶段：{WORKFLOW_STAGE_LABELS[currentStage]}（只读）
            </p>
          )}
          <div className="grid grid-cols-4 gap-1" aria-label="四阶段任务流程" role="list">
            {WORKFLOW_STAGES.map((stage, index) => {
              const isCurrent = stage === currentStage
              const isPast = index < currentIndex
              return (
                <div
                  key={stage}
                  className="relative flex min-w-0 flex-col items-center gap-1.5"
                  role="listitem"
                >
                  {index > 0 && (
                    <div
                      className={cn(
                        'absolute right-1/2 top-4 h-0.5 w-[calc(100%-8px)] translate-x-[-16px]',
                        index <= currentIndex ? 'bg-primary/45' : 'bg-slate-200',
                      )}
                    />
                  )}
                  <div
                    className={cn(
                      'relative z-10 grid h-8 w-8 place-items-center rounded-full border',
                      isCurrent && 'border-primary bg-accent text-primary ring-2 ring-primary/15',
                      isPast && 'border-primary/30 bg-primary/10 text-primary',
                      !isCurrent && !isPast && 'border-slate-200 bg-white text-slate-300',
                    )}
                  >
                    <WorkflowStageIcon stage={stage} size={15} strokeWidth={2.2} />
                  </div>
                  <span
                    className={cn(
                      'whitespace-nowrap text-[11px] font-medium',
                      isCurrent ? 'text-primary' : isPast ? 'text-slate-500' : 'text-slate-300',
                    )}
                  >
                    {WORKFLOW_STAGE_LABELS[stage]}
                  </span>
                </div>
              )
            })}
          </div>

          <div className="mt-4 space-y-2.5">
            {!canUseOwnerActions && (
              <p className="py-2 text-center text-[13px] leading-6 text-slate-400">
                只有任务负责人可以执行流程操作
              </p>
            )}

            {actions.map((action) => {
              const variant = workflowActionVariant(action)
              const active = selectedAction === action
              return (
                <button
                  key={action}
                  type="button"
                  disabled={!canUseOwnerActions}
                  onClick={() => select(action)}
                  className={cn(
                    'h-[46px] w-full rounded-xl text-[15px] font-semibold transition active:scale-[0.99] disabled:opacity-40',
                    variant === 'danger' && 'border border-red-200 bg-red-50 text-red-600',
                    variant === 'secondary' && 'border border-border bg-background text-foreground',
                    variant === 'primary' && 'bg-primary text-primary-foreground',
                    active && 'ring-2 ring-primary/25 ring-offset-1',
                  )}
                >
                  {workflowActionLabel(action, currentStage)}
                </button>
              )
            })}

            {canUseOwnerActions && actions.length === 0 && (
              <p className="py-2 text-center text-[13px] text-slate-400">
                当前没有需要你处理的流程操作
              </p>
            )}

            {selectedAction && (
              <button
                type="button"
                onClick={() => select(null)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-[14px] text-slate-500 active:bg-slate-100"
              >
                <Trash2 size={14} />
                清除已选操作
              </button>
            )}
          </div>

          {autoFollowUp && (autoFollowUp.canEnable || autoFollowUp.enabled) && (
            <div className="mt-4 border-t border-border pt-4">
              <div className="flex items-center gap-3">
                <div className="min-w-0">
                  <div className="text-[15px] text-[#344054]">自动跟进</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-muted-foreground">
                    15 分钟无智能体回复时自动跟进
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="自动跟进"
                  aria-pressed={autoFollowUp.canEnable ? autoFollowUp.enabled : undefined}
                  disabled={autoFollowUp.pending}
                  onClick={() => onToggleAutoFollowUp?.(!autoFollowUp.enabled)}
                  className={cn(
                    'ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-3.5 py-1.5 text-[14px] font-semibold transition-colors disabled:opacity-50',
                    autoFollowUp.enabled
                      ? autoFollowUp.canEnable
                        ? 'bg-primary/10 text-primary'
                        : 'bg-destructive/10 text-destructive'
                      : 'border border-border bg-background text-foreground',
                  )}
                >
                  {autoFollowUp.canEnable ? (
                    <>
                      {autoFollowUp.enabled && <Check size={12} />}
                      {autoFollowUp.enabled ? '已开启' : '开启'}
                    </>
                  ) : (
                    '关闭'
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}
