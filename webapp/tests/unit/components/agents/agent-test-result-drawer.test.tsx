import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'

describe('AgentTestResultDrawer', () => {
  it('shows every managed self-test completion proof', () => {
    render(
      <AgentTestResultDrawer
        open
        onOpenChange={vi.fn()}
        result={{
          ok: true,
          durationMs: 1200,
          agentComment: 'nonce',
          taskId: 2,
          sessionId: 3,
          commentObserved: true,
          turnCompleted: true,
          terminalClosed: true,
          statusAcked: true,
          relayDrained: true,
          daemonCleaned: true,
          hiddenRecordsDeleted: true,
        }}
      />,
    )
    for (const label of [
      '评论已观察',
      'Turn 已完成',
      'Terminal 已关闭',
      '状态已确认',
      'Relay 已释放',
      'Daemon 已清理',
      '隐藏记录已删除',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
  })
})
