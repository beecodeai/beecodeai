/**
 * BlockRenderer — V4 flat block 模型
 *
 * 根据 block.type 分发到对应组件。6 种类型：user_message / text / thinking / tool_use / subagent / system
 */

import type {
  ContentBlock,
  SubagentBlock,
  SystemBlock,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
  UserMessageBlock,
} from '@/types/chat'
import { SubagentBlockView } from './subagent-block-view'
import { SystemBlockView } from './system-block-view'
import { TextBlockView } from './text-block-view'
import { ThinkingBlockView } from './thinking-block-view'
import { ToolUseBlockView } from './tool-use-block-view'
import { UserMessageBlockView } from './user-message-block-view'

export interface BlockRendererProps {
  taskId?: string
  block: ContentBlock
  expanded: boolean
  onToggle: () => void
}

export function BlockRenderer({ taskId, block, expanded, onToggle }: BlockRendererProps) {
  switch (block.type) {
    case 'user_message':
      return <UserMessageBlockView block={block as UserMessageBlock} />
    case 'text':
      return (
        <TextBlockView
          taskId={taskId}
          block={block as TextBlock}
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
    case 'subagent':
      return (
        <SubagentBlockView block={block as SubagentBlock} expanded={expanded} onToggle={onToggle} />
      )
    case 'system':
      return (
        <SystemBlockView block={block as SystemBlock} expanded={expanded} onToggle={onToggle} />
      )
    default:
      return null
  }
}
