import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TimelineEventRow } from '@/components/chat/timeline-event-row'

describe('TimelineEventRow', () => {
  it('shows event time and UTF-8 token estimate for long content', () => {
    render(
      <TimelineEventRow
        block={{ type: 'text', id: 'text-1', content: '好'.repeat(81), occurredAt: 0 }}
      >
        <div>正文</div>
      </TimelineEventRow>,
    )
    expect(screen.getByText('08:00:00')).toBeInTheDocument()
    expect(screen.getByText('~61 tokens')).toBeInTheDocument()
  })

  it('uses a dash when an old event has no timestamp', () => {
    render(
      <TimelineEventRow block={{ type: 'text', id: 'text-2', content: 'short' }}>
        <div>正文</div>
      </TimelineEventRow>,
    )
    expect(screen.getByText('—')).toBeInTheDocument()
  })
})
