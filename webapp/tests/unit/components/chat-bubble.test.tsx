/**
 * chat-bubble.test.tsx — 聊天气泡样式回归测试
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { AssistantBubble, UserBubble } from '@/components/chat/chat-bubble'
import type { ContentBlock } from '@/types/chat'

const noop = () => {}

describe('UserBubble', () => {
  it('使用 primary/10 背景且无阴影', () => {
    render(<UserBubble content="用户消息" />)
    const bubble = screen.getByText('用户消息').closest('div.rounded-2xl')
    expect(bubble).toHaveClass('bg-primary/10')
    expect(bubble).not.toHaveClass('shadow-sm')
  })
})

describe('AssistantBubble', () => {
  it('TextBlock 折叠态使用白色背景且无边框', () => {
    const blocks: ContentBlock[] = [{ type: 'text', id: 't-1', content: 'Agent 文本消息' }]
    render(
      <AssistantBubble
        blocks={blocks}
        expandedBlocks={new Set()}
        onToggleExpand={noop}
        onApprove={noop}
        onDeny={noop}
        onApproveForQuestion={noop}
        onElicitation={noop}
      />,
    )
    const button = screen.getByText('Agent 文本消息').closest('[role="button"]')
    const container = button?.parentElement
    expect(container).toHaveClass('bg-white')
    expect(container).not.toHaveClass('border')
  })

  it('ThinkingBlock 折叠态使用白色背景且无边框', () => {
    const blocks: ContentBlock[] = [{ type: 'thinking', id: 'th-1', content: '思考过程内容' }]
    render(
      <AssistantBubble
        blocks={blocks}
        expandedBlocks={new Set()}
        onToggleExpand={noop}
        onApprove={noop}
        onDeny={noop}
        onApproveForQuestion={noop}
        onElicitation={noop}
      />,
    )
    const button = screen.getByText('思考过程内容').closest('[role="button"]')
    const container = button?.parentElement
    expect(container).toHaveClass('bg-white')
    expect(container).not.toHaveClass('border')
  })
})
