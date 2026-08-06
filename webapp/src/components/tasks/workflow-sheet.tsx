import { Trash2 } from 'lucide-react'
import { WorkflowStageIcon } from '@/components/tasks/workflow-stage-icon.js'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer.js'
import {
  getBossWorkflowActions,
  WORKFLOW_ACTION_LABELS,
  WORKFLOW_STAGE_LABELS,
  WORKFLOW_STAGES,
  type WorkflowAction,
  type WorkflowStage,
} from '@/lib/task-workflow.js'
import { cn } from '@/lib/utils.js'

interface WorkflowSheetProps {
  open: boolean
  currentStage: WorkflowStage
  selectedAction: WorkflowAction | null
  onClose: () => void
  onSelect: (action: WorkflowAction | null) => void
}

const WAITING_TEXT: Record<WorkflowStage, string> = {
  discussing: '执行者与审查者正在准备方案',
  proposed: '等待你审批方案',
  developing: '执行者正在实施',
  reviewing: '审查者正在检查成果',
  acceptance: '等待你最终验收',
  done: '任务成果已验收',
}

export function WorkflowSheet({
  open,
  currentStage,
  selectedAction,
  onClose,
  onSelect,
}: WorkflowSheetProps) {
  const currentIndex = WORKFLOW_STAGES.indexOf(currentStage)
  const actions = getBossWorkflowActions(currentStage)

  const select = (action: WorkflowAction | null) => {
    onSelect(action)
    onClose()
  }

  return (
    <Drawer open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DrawerContent className="min-h-[30vh]">
        <DrawerHeader className="pb-3">
          <DrawerTitle className="text-center">任务流程</DrawerTitle>
          <DrawerDescription className="sr-only">
            查看六阶段进度并选择当前可执行的流程操作
          </DrawerDescription>
        </DrawerHeader>

        <div className="px-4 pb-6 overflow-y-auto">
          <div className="grid grid-cols-6 gap-1" aria-label="六阶段任务流程" role="list">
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
                      isCurrent && 'border-primary bg-primary text-white shadow-sm',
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

          <div className="mt-5 rounded-xl bg-slate-50 px-3.5 py-3 text-center text-[14px] text-slate-600">
            {WAITING_TEXT[currentStage]}
          </div>

          <div className="mt-4 space-y-2">
            {actions.map((action) => {
              const destructive = ['request-revision', 'reject', 'rediscuss'].includes(action)
              const active = selectedAction === action
              return (
                <button
                  key={action}
                  type="button"
                  onClick={() => select(action)}
                  className={cn(
                    'w-full rounded-xl border px-4 py-3 text-[15px] font-semibold transition active:scale-[0.99]',
                    destructive
                      ? 'border-red-200 bg-red-50 text-red-600'
                      : 'border-primary bg-primary text-primary-foreground',
                    active && 'ring-2 ring-primary/25 ring-offset-1',
                  )}
                >
                  {WORKFLOW_ACTION_LABELS[action]}
                </button>
              )
            })}

            {actions.length === 0 && (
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
        </div>
      </DrawerContent>
    </Drawer>
  )
}
