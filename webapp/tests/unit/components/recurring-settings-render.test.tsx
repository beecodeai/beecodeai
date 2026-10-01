import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type RecurringFormState, RecurringSettings } from '@/components/tasks/recurring-settings'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'

const state: RecurringFormState = {
  isRecurring: true,
  triggerMode: 'manual',
  draft: { kind: 'manual' },
  recurringAgentId: 1,
}

const agents: AgentConfig[] = [
  {
    id: 1,
    computerId: 11,
    name: 'Alpha',
    providerId: 21,
    builtinModel: '',
    description: '',
    runtimeType: 'claude',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: 2,
    computerId: 12,
    name: 'Beta',
    providerId: 22,
    builtinModel: '',
    description: '',
    runtimeType: 'claude',
    order: null,
    createdAt: 0,
    updatedAt: 0,
  },
]

beforeEach(() => {
  useAgentStore.setState({ eligibleAgents: agents, eligibleLoaded: true })
})

afterEach(() => {
  useComputerStore.getState().reset()
  useRepoStore.setState({ repos: [] })
})

describe('RecurringSettings Agent picker', () => {
  it('shows Computer / Agent for the selected value and every picker option', () => {
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'Alpha Computer',
          deletedAt: null,
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 12,
          name: 'Retired Computer',
          deletedAt: 1,
          createdAt: 0,
          updatedAt: 1,
        },
      ],
    })

    render(<RecurringSettings state={state} onChange={vi.fn()} agents={agents} />)

    expect(screen.getAllByText('Alpha Computer / Alpha')).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: /Alpha Computer \/ Alpha/ })[0])
    expect(screen.getByText('Retired Computer（已删除） / Beta')).toBeInTheDocument()
    expect(screen.queryByText(/Provider #/)).not.toBeInTheDocument()
  })

  it('includes a repo agent that the current user does not own', () => {
    useComputerStore.setState({
      computers: [
        {
          id: 11,
          name: 'Alpha Computer',
          deletedAt: null,
          createdAt: 0,
          updatedAt: 0,
        },
        {
          id: 12,
          name: 'Shared Computer',
          deletedAt: null,
          createdAt: 0,
          updatedAt: 0,
        },
      ],
    })
    useRepoStore.setState({
      repos: [
        {
          id: 7,
          name: 'Shared repo',
          agents: [{ agentId: 2, name: 'Beta', computerId: 12 }],
        },
      ],
    } as never)

    render(
      <RecurringSettings
        state={state}
        onChange={vi.fn()}
        agents={agents}
        repoId={7}
        taskMemberAgentIds={[1]}
      />,
    )
    fireEvent.click(screen.getAllByRole('button', { name: /Alpha Computer \/ Alpha/ })[0])
    expect(screen.getByText('Shared Computer / Beta')).toBeInTheDocument()
  })
})
