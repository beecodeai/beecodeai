import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { formatTokenEstimate, TimelineEventRow } from '@/components/chat/timeline-event-row'

describe('TimelineEventRow', () => {
  it('shows event time and the timeline marker for a non-final event', () => {
    const { getByTestId } = render(
      <TimelineEventRow
        block={{ type: 'text', id: 'text-1', content: '好'.repeat(81), occurredAt: 0 }}
        isLast={false}
      >
        <div>正文</div>
      </TimelineEventRow>,
    )
    expect(screen.getByText('08:00:00')).toBeInTheDocument()
    expect(screen.queryByText('~61 tokens')).not.toBeInTheDocument()
    expect(getByTestId('timeline-marker')).toBeInTheDocument()
    expect(getByTestId('timeline-connector')).toBeInTheDocument()
  })

  it('uses a dash when an old event has no timestamp', () => {
    const { getByTestId, queryByTestId } = render(
      <TimelineEventRow block={{ type: 'text', id: 'text-2', content: 'short' }} isLast>
        <div>正文</div>
      </TimelineEventRow>,
    )
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(getByTestId('timeline-marker')).toBeInTheDocument()
    expect(queryByTestId('timeline-connector')).not.toBeInTheDocument()
  })

  it('renders the K estimate inside the event bubble when content exceeds 1000 tokens', () => {
    render(
      <TimelineEventRow
        block={{ type: 'text', id: 'text-3', content: 'a'.repeat(4001), occurredAt: 0 }}
        isLast
      >
        <div>正文</div>
      </TimelineEventRow>,
    )
    expect(screen.getByText('~1.0K')).toBeInTheDocument()
  })

  it('only shows token estimates above 1000 and formats them as K', () => {
    expect(formatTokenEstimate(1000)).toBeNull()
    expect(formatTokenEstimate(1250)).toBe('~1.3K')
    expect(formatTokenEstimate(12_500)).toBe('~13K')
  })
})
