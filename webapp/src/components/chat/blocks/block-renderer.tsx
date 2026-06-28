/**
 * BlockRenderer — 根据 block.type 分发到对应的 Block 组件
 */
import type {
  AskUserQuestionBlock,
  ContentBlock,
  ElicitationBlock,
  EventBlock,
  PermissionBlock,
  PlanBlock,
  SubagentBlock,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
} from '@/types/chat'
import { AskUserQuestionBlockView } from './ask-user-question-view'
import { ElicitationBlockView } from './elicitation-block-view'
import { EventBlockView } from './event-block-view'
import { PermissionBlockView } from './permission-block-view'
import { PlanBlockView } from './plan-block-view'
import { SubagentBlockView } from './subagent-block-view'
import { TextBlockView } from './text-block-view'
import { ThinkingBlockView } from './thinking-block-view'
import { ToolUseBlockView } from './tool-use-block-view'

interface BlockRendererProps {
  block: ContentBlock
  isStreaming?: boolean
  expanded: boolean
  onToggle: () => void
  onApprove: () => void
  onDeny: () => void
  onApproveForQuestion: (answers: Record<string, string>) => void
  onElicitation: (response: string) => void
}

export function BlockRenderer({
  block,
  isStreaming,
  expanded,
  onToggle,
  onApprove,
  onDeny,
  onApproveForQuestion,
  onElicitation,
}: BlockRendererProps) {
  switch (block.type) {
    case 'text':
      return (
        <TextBlockView
          block={block as TextBlock}
          isStreaming={isStreaming}
          expanded={expanded}
          onToggle={onToggle}
        />
      )
    case 'thinking':
      return (
        <ThinkingBlockView block={block as ThinkingBlock} expanded={expanded} onToggle={onToggle} />
      )
    case 'tool_use':
      return (
        <ToolUseBlockView block={block as ToolUseBlock} expanded={expanded} onToggle={onToggle} />
      )
    case 'plan':
      return (
        <PlanBlockView
          block={block as PlanBlock}
          expanded={expanded}
          onToggle={onToggle}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      )
    case 'permission':
      return (
        <PermissionBlockView
          block={block as PermissionBlock}
          expanded={expanded}
          onToggle={onToggle}
          onApprove={onApprove}
          onDeny={onDeny}
        />
      )
    case 'ask_user_question':
      return (
        <AskUserQuestionBlockView
          block={block as AskUserQuestionBlock}
          onApprove={onApproveForQuestion}
          onDeny={onDeny}
        />
      )
    case 'subagent':
      return (
        <SubagentBlockView block={block as SubagentBlock} expanded={expanded} onToggle={onToggle} />
      )
    case 'elicitation':
      return <ElicitationBlockView block={block as ElicitationBlock} onRespond={onElicitation} />
    case 'event':
      return <EventBlockView block={block as EventBlock} />
    default:
      return null
  }
}
