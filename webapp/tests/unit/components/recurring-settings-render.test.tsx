import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type RecurringFormState, RecurringSettings } from '@/components/tasks/recurring-settings'
import type { AgentConfig } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'

const state: RecurringFormState = {
  isRecurring: true,
  triggerMode: 'manual',
  draft: { kind: 'manual' },
  recurringAgentId: 'alpha',
}

const agents: AgentConfig[] = [
  {
    id: 'alpha',
    computerId: 'computer-a',
    displayName: 'Alpha',
    providerId: 'provider-a',
    builtinModel: '',
    description: '',
    runtimeType: 'claude',
    messageDeliveryScript: null,
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 'beta',
    computerId: 'computer-b',
    displayName: 'Beta',
    providerId: 'provider-b',
    builtinModel: '',
    description: '',
    runtimeType: 'claude',
    messageDeliveryScript: null,
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

afterEach(() => useComputerStore.getState().reset())

describe('RecurringSettings Agent picker', () => {
  it('shows Computer / Agent for the selected value and every picker option', () => {
    useComputerStore.setState({
      computers: [
        {
          id: 'computer-a',
          display_name: 'Alpha Computer',
          deleted_at: null,
          created_at: 0,
          updated_at: 0,
        },
        {
          id: 'computer-b',
          display_name: 'Retired Computer',
          deleted_at: 1,
          created_at: 0,
          updated_at: 1,
        },
      ],
    })

    render(<RecurringSettings state={state} onChange={vi.fn()} agents={agents} />)

    expect(screen.getAllByText('Alpha Computer / alpha')).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: /Alpha Computer \/ alpha/ })[0])
    expect(screen.getByText('Retired Computer（已删除） / beta')).toBeInTheDocument()
    expect(screen.getByText('provider-b')).toBeInTheDocument()
  })
})
