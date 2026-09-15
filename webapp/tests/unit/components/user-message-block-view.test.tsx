import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { UserMessageBlockView } from '@/components/chat/blocks/user-message-block-view'

describe('UserMessageBlockView', () => {
  it('keeps daemon messages collapsed until the user expands them', () => {
    const content =
      '这是一条足够长的用户消息，用来验证时间线默认只显示单行预览，并且点击后仍可查看没有截断的完整正文内容。'
    render(
      <UserMessageBlockView
        block={{ type: 'user_message', id: 'user-1', content, source: 'daemon' }}
      />,
    )

    expect(screen.queryByText('用户消息')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText(content)).toBeInTheDocument()
  })
})
