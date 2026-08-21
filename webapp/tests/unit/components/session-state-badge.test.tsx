import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SessionStateBadge } from '@/components/session-state-badge'

describe('SessionStateBadge', () => {
  it('shows the canonical state while keeping diagnostic detail in the accessible label', () => {
    render(
      <SessionStateBadge
        state="unknown"
        name="agent-a"
        label="状态未知"
        detail="Computer 离线 · 最后观测：执行中（记录于 2026-08-15）"
        reachability="offline"
      />,
    )

    const badge = screen.getByLabelText(
      'agent-a：状态未知：Computer 离线 · 最后观测：执行中（记录于 2026-08-15）',
    )
    expect(badge).toHaveAttribute('data-state', 'unknown')
    expect(badge).toHaveAttribute('data-reachability', 'offline')
    expect(badge).toHaveAttribute('data-live', 'false')
    expect(badge).toHaveStyle({ color: '#8e8e93' })
    expect(screen.getByText('agent-a')).toBeInTheDocument()
    expect(badge.querySelector('[aria-hidden="true"]')).toHaveTextContent('状态未知')
    expect(screen.queryByText(/记录于/)).not.toBeInTheDocument()
  })
})
