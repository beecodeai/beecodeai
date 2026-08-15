import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { AgentStateBadge } from '@/components/agent-state-badge'

describe('AgentStateBadge', () => {
  it('exposes last-known and unreachable context without expanding the visible label', () => {
    render(
      <AgentStateBadge
        state="turn-running"
        name="agent-a"
        label="执行中（记录于 2026-08-15） · Computer 离线"
        reachability="offline"
      />,
    )

    const badge = screen.getByLabelText('agent-a：执行中（记录于 2026-08-15） · Computer 离线')
    expect(badge).toHaveAttribute('data-state', 'turn-running')
    expect(badge).toHaveAttribute('data-reachability', 'offline')
    expect(badge).toHaveAttribute('data-live', 'false')
    expect(badge).toHaveStyle({ color: '#8e8e93' })
    expect(screen.getByText('agent-a')).toBeInTheDocument()
    expect(screen.getByText('离线')).toBeInTheDocument()
    expect(screen.queryByText(/记录于/)).not.toBeInTheDocument()
  })
})
