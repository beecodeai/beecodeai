import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { copy, createComputer } = vi.hoisted(() => ({
  copy: vi.fn(),
  createComputer: vi.fn(),
}))

const installCommand =
  "sudo bash daemon/install.sh --server-url 'https://center.example.test' --computer-id 'computer-1'"
const state = {
  creationResult: { computerId: 'computer-1', installCommand },
  createComputer,
}

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy, copied: false }),
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: (selector: (value: typeof state) => unknown) => selector(state),
}))

import { ComputerCreate } from '@/pages/computers/create'

describe('ComputerCreate installation instructions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows the clone, repo-root install, and online steps with a copyable command', () => {
    render(
      <MemoryRouter>
        <ComputerCreate />
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { name: '1. Clone 仓库' })).toBeInTheDocument()
    expect(
      screen.getByText('将 BeeCodeAI 仓库 clone 到目标电脑，并进入仓库根目录。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '2. 执行安装命令' })).toBeInTheDocument()
    expect(screen.getByText('在仓库根目录执行以下命令。')).toBeInTheDocument()
    expect(screen.getByText(installCommand)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '3. 等待电脑上线' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }))
    expect(copy).toHaveBeenCalledWith(installCommand)
  })
})
