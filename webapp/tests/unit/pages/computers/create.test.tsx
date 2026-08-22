import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createComputer } = vi.hoisted(() => ({
  createComputer: vi.fn(),
}))

const computer = {
  id: 7,
  name: '工作站',
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
}

vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (value: typeof storeState) => unknown) => selector(storeState),
}))

const storeState = {
  computers: [],
  createComputer,
}

import { ComputerCreate } from '@/pages/computers/create'

describe('ComputerCreate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('submits the trimmed name and lands on the created computer detail', async () => {
    createComputer.mockResolvedValue(computer)
    render(
      <MemoryRouter initialEntries={['/computers/create']}>
        <Routes>
          <Route path="/computers/create" element={<ComputerCreate />} />
          <Route path="/computers/:computerId" element={<div>detail destination</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByPlaceholderText('例如：工作站'), { target: { value: ' 工作站 ' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(screen.getByText('detail destination')).toBeInTheDocument())
    expect(createComputer).toHaveBeenCalledWith('工作站')
  })

  it('keeps the form when creation fails', async () => {
    createComputer.mockRejectedValue(new Error('创建失败'))
    render(
      <MemoryRouter initialEntries={['/computers/create']}>
        <Routes>
          <Route path="/computers/create" element={<ComputerCreate />} />
          <Route path="/computers/:computerId" element={<div>detail destination</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.change(screen.getByPlaceholderText('例如：工作站'), { target: { value: '工作站' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))

    await waitFor(() => expect(createComputer).toHaveBeenCalled())
    expect(screen.queryByText('detail destination')).not.toBeInTheDocument()
    expect(screen.getByPlaceholderText('例如：工作站')).toHaveValue('工作站')
  })
})
