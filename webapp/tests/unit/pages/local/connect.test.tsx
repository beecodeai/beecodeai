import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  connectDaemon: vi.fn(),
  uninstallDaemon: vi.fn(),
}))

vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => true,
  localRuntime: {
    status: mocks.status,
    connectDaemon: mocks.connectDaemon,
    uninstallDaemon: mocks.uninstallDaemon,
  },
}))

import { LocalConnectPage } from '@/pages/local/connect'

function status(daemon: Record<string, unknown>) {
  return {
    mode: 'daemon',
    server: {
      state: 'idle',
      installed: true,
      detail: '',
      addresses: [],
      bootstrapCode: null,
      search: 'ok',
    },
    daemon: {
      state: 'starting',
      detail: '',
      computerId: 12,
      serverUrl: 'http://192.168.1.10:9630',
      computerName: null,
      link: null,
      linkDetail: null,
      ...daemon,
    },
    adb: { available: true, state: 'not_ready', detail: '', paired: false },
    battery: { ignoring: false },
    autoStart: false,
    autoStartPlatform: 'default',
    version: 'test',
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/local/connect']}>
      <Routes>
        <Route path="/local/connect" element={<LocalConnectPage />} />
        <Route path="/local" element={<div>本机页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('接入配置页', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.uninstallDaemon.mockResolvedValue(undefined)
  })

  it('还没提交就返回，不动单独使用已有的接入器配置', async () => {
    render(
      <MemoryRouter initialEntries={['/local', '/local/connect']} initialIndex={1}>
        <Routes>
          <Route path="/local/connect" element={<LocalConnectPage />} />
          <Route path="/local" element={<div>本机页</div>} />
        </Routes>
      </MemoryRouter>,
    )
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(await screen.findByText('本机页')).toBeInTheDocument()
    expect(mocks.uninstallDaemon).not.toHaveBeenCalled()
  })

  it('配置码有问题时就地给原因，不进等待态', async () => {
    mocks.connectDaemon.mockRejectedValue(new Error('配置码已过期，请让管理员重新生成。'))
    renderPage()
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: 'beecodeai_abc' } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))
    expect(await screen.findByText('配置码已过期，请让管理员重新生成。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument()
  })

  it('预校验通过后等待接入器起来，成功进入本机页', async () => {
    mocks.connectDaemon.mockResolvedValue({ computerId: 12, name: 'Redmi K80' })
    mocks.status.mockResolvedValue(status({ state: 'running', link: 'online' }))
    renderPage()
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: 'beecodeai_abc' } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))
    expect(await screen.findByText('本机页')).toBeInTheDocument()
  })

  it('接入器起不来时把原因留在配置页，可重试', async () => {
    mocks.connectDaemon.mockResolvedValue({ computerId: 12 })
    mocks.status.mockResolvedValue(status({ state: 'stopped', detail: '运行环境准备失败' }))
    renderPage()
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: 'beecodeai_abc' } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))
    expect(await screen.findByText('运行环境准备失败')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '接入' })).toBeInTheDocument()
  })

  it('等待中可取消，取消会清掉这次未完成的接入', async () => {
    mocks.connectDaemon.mockResolvedValue({ computerId: 12 })
    mocks.status.mockResolvedValue(status({ state: 'starting', detail: '正在准备运行环境…' }))
    renderPage()
    fireEvent.change(screen.getByLabelText('配置码'), { target: { value: 'beecodeai_abc' } })
    fireEvent.click(screen.getByRole('button', { name: '接入' }))
    fireEvent.click(await screen.findByRole('button', { name: '取消接入' }))
    await waitFor(() => expect(mocks.uninstallDaemon).toHaveBeenCalledTimes(1))
  })
})
