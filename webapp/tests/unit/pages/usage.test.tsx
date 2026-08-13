import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()
const listComputers = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate }, computer: { list: listComputers } }),
}))

import { UsagePage } from '@/pages/usage'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'

afterEach(() => {
  generate.mockReset()
  listComputers.mockReset().mockResolvedValue([])
  useUsageStore.getState().reset()
  useComputerStore.getState().reset()
})

describe('UsagePage', () => {
  it('starts the first report automatically and shows a loading state', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 'computer-1',
          display_name: 'Workstation',
          deleted_at: null,
          created_at: 1,
          updated_at: 1,
        },
      ],
    })
    useUsageStore.getState().selectComputer('computer-1')
    generate.mockReturnValue(new Promise(() => {}))

    render(
      <MemoryRouter>
        <UsagePage />
      </MemoryRouter>,
    )

    await waitFor(() =>
      expect(generate).toHaveBeenCalledWith({ computer_id: 'computer-1', days: 7 }),
    )
    expect(screen.getByRole('button', { name: '生成中' })).toBeDisabled()
    expect(screen.queryByText('生成本机用量报告')).not.toBeInTheDocument()
  })
})

it('requires the user to choose a Computer before generating a report', async () => {
  useComputerStore.setState({
    computers: [
      {
        id: 'computer-1',
        display_name: 'Workstation',
        deleted_at: null,
        created_at: 1,
        updated_at: 1,
      },
    ],
  })
  render(
    <MemoryRouter>
      <UsagePage />
    </MemoryRouter>,
  )
  expect(await screen.findByRole('button', { name: '选择电脑' })).toBeInTheDocument()
  expect(generate).not.toHaveBeenCalled()
})
