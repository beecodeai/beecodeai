import {
  BadgeCheck,
  CircleCheckBig,
  FileText,
  Hammer,
  MessageCircle,
  SearchCheck,
} from 'lucide-react'
import type { ComponentProps } from 'react'
import type { WorkflowStage } from '@/lib/task-workflow.js'

type IconProps = ComponentProps<typeof MessageCircle>

export function WorkflowStageIcon({ stage, ...props }: IconProps & { stage: WorkflowStage }) {
  const Icon = {
    discussing: MessageCircle,
    proposed: FileText,
    developing: Hammer,
    reviewing: SearchCheck,
    acceptance: BadgeCheck,
    done: CircleCheckBig,
  }[stage]
  return <Icon {...props} />
}
