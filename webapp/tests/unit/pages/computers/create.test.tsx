import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { copy, createComputer } = vi.hoisted(() => ({
  copy: vi.fn(),
  createComputer: vi.fn(),
}))

const installCommand =
  "./install.sh install --server-url 'https://center.example.test' --computer-id 'computer-1'"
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

  it('shows release download, install, and online steps with a copyable command', () => {
    render(
      <MemoryRouter>
        <ComputerCreate />
      </MemoryRouter>,
    )

    expect(screen.getByRole('heading', { name: '1. 下载并解压安装包' })).toBeInTheDocument()
    expect(
      screen.getByText('下载目标平台安装包并解压，目录内只有程序和安装脚本。'),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '2. 执行安装命令' })).toBeInTheDocument()
    expect(
      screen.getByText(
        'Linux 或 macOS 在解压目录执行以下命令；Windows 按发布文档用 PowerShell 执行同目录的 install.ps1。',
      ),
    ).toBeInTheDocument()
    expect(screen.getByText(installCommand)).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '3. 等待电脑上线' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }))
    expect(copy).toHaveBeenCalledWith(installCommand)
  })
})
