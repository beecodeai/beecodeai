import { CircleCheckBig, ClipboardCheck, FileSearch, Hammer, MessageCircle } from 'lucide-react'
import type { ComponentProps } from 'react'
import type { AnyWorkflowStage } from '@/lib/task-workflow.js'

type IconProps = ComponentProps<typeof MessageCircle>

export function WorkflowStageIcon({
  stage,
  ...props
}: IconProps & { stage: AnyWorkflowStage }) {
  const Icon = {
    discussing: MessageCircle,
    developing: Hammer,
    reviewing: FileSearch,
    acceptance: ClipboardCheck,
    done: CircleCheckBig,
  }[stage]
  return <Icon {...props} />
}
