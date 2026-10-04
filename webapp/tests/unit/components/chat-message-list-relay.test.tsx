import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ChatMessageList } from '@/components/chat/chat-message-list.js'
import type { SessionRelayState } from '@/services/subscription-registry.js'

vi.mock('react-virtuoso', () => ({ Virtuoso: () => <div data-testid="messages" /> }))

function renderList(relayState: SessionRelayState, hasMessages = false) {
  render(
    <ChatMessageList
      blocks={hasMessages ? ([{ id: 'one', type: 'system' }] as never[]) : []}
      expandedBlocks={new Set()}
      isStreaming={false}
      loading={false}
      relayState={relayState}
      onToggleExpand={vi.fn()}
    />,
  )
}

describe('ChatMessageList relay presentation', () => {
  it('shows successful zero messages as a normal empty state', () => {
    renderList({ kind: 'live' })
    expect(screen.getByText('暂无消息')).toBeInTheDocument()
    expect(screen.queryByText('消息加载失败')).not.toBeInTheDocument()
  })

  it('shows a new session runtime as a neutral starting state, not an error', () => {
    renderList({ kind: 'starting' })
    expect(screen.getByText('编程引擎启动中')).toBeInTheDocument()
    expect(screen.getByText('启动完成后会自动显示对话')).toBeInTheDocument()
    expect(screen.queryByText('本地消息记录已不存在')).not.toBeInTheDocument()
  })

  it.each([
    ['store-not-found', '本地消息记录已不存在'],
    ['computer-offline', '电脑离线，暂时无法读取消息'],
    ['computer-deleted', '电脑已删除，消息不可用'],
  ] as const)('shows %s as a distinct unavailable fact', (reason, label) => {
    renderList({ kind: 'unavailable', reason, diagnostic: 'diagnostic' })
    expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('keeps existing messages visible while relay is interrupted', () => {
    renderList({ kind: 'interrupted' }, true)
    expect(screen.getByText('实时消息连接已中断，正在恢复')).toBeInTheDocument()
    expect(screen.getByTestId('messages')).toBeInTheDocument()
  })
})
