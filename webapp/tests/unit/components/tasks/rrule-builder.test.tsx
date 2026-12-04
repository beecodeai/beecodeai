import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RRuleFields } from '@/components/tasks/rrule-builder/rrule-builder'
import { createDefaultDraft } from '@/lib/rrule-draft'

describe('RRuleFields', () => {
  it('renders the current rule summary and reports edits', () => {
    const onChange = vi.fn()
    render(<RRuleFields draft={createDefaultDraft()} onChange={onChange} />)
    expect(screen.getByText(/每小时/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '每天' }))
    expect(onChange).toHaveBeenCalled()
  })
})
