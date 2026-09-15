import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { CollapsibleCard } from '@/components/chat/collapsible-card'
import { formatTokenEstimate, TimelineEventRow } from '@/components/chat/timeline-event-row'

describe('TimelineEventRow', () => {
  it('puts the time inside the bubble header as its leftmost item', () => {
    render(
      <TimelineEventRow
        block={{ type: 'text', id: 'text-1', content: '好'.repeat(81), occurredAt: 0 }}
      >
        <CollapsibleCard
          expanded={false}
          onToggle={() => undefined}
          icon={<span>图标</span>}
          title="正文"
        />
      </TimelineEventRow>,
    )
    const header = screen.getByRole('button')
    const time = screen.getByText('08:00:00')
    expect(header).toContainElement(time)
    expect(header.firstElementChild).toBe(time)
    expect(screen.queryByText('~61 tokens')).not.toBeInTheDocument()
    expect(screen.queryByTestId('timeline-marker')).not.toBeInTheDocument()
    expect(screen.queryByTestId('timeline-connector')).not.toBeInTheDocument()
  })

  it('uses a dash when an old event has no timestamp', () => {
    render(
      <TimelineEventRow block={{ type: 'text', id: 'text-2', content: 'short' }}>
        <CollapsibleCard
          expanded={false}
          onToggle={() => undefined}
          icon={<span>图标</span>}
          title="正文"
        />
      </TimelineEventRow>,
    )
    expect(screen.getByRole('button')).toContainElement(screen.getByText('—'))
  })

  it('puts right-side metadata before the arrow without overlaying the title', () => {
    render(
      <TimelineEventRow
        block={{ type: 'text', id: 'text-3', content: 'a'.repeat(4001), occurredAt: 0 }}
      >
        <CollapsibleCard
          expanded={false}
          onToggle={() => undefined}
          icon={<span>图标</span>}
          title="一段很长但只能在剩余空间内截断的标题"
          badge={<span>3.7s</span>}
        />
      </TimelineEventRow>,
    )
    const header = screen.getByRole('button')
    const metadata = screen.getByTestId('event-metadata')
    expect(header).toContainElement(metadata)
    expect(metadata).toHaveTextContent('3.7s')
    expect(metadata).toHaveTextContent('~1.0K')
    expect(metadata.nextElementSibling).toBe(header.lastElementChild)
    expect(screen.getByTestId('event-title')).toHaveClass('min-w-0', 'truncate')
  })

  it('only shows token estimates above 1000 and formats them as K', () => {
    expect(formatTokenEstimate(1000)).toBeNull()
    expect(formatTokenEstimate(1250)).toBe('~1.3K')
    expect(formatTokenEstimate(12_500)).toBe('~13K')
  })
})
