import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  normalizeServerUrl: vi.fn(),
  health: vi.fn(),
  close: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@/services/server-url', () => ({
  getServerUrl: mocks.getServerUrl,
  normalizeServerUrl: mocks.normalizeServerUrl,
}))
vi.mock('@/lib/sdk/client', () => ({ createClient: mocks.createClient }))

import { SetupScreen } from '@/pages/setup'

describe('SetupScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getServerUrl.mockReturnValue(null)
    mocks.normalizeServerUrl.mockImplementation((value: string) => value.trim().replace(/\/$/, ''))
    mocks.health.mockResolvedValue({ initialized: true })
    mocks.close.mockResolvedValue(undefined)
    mocks.createClient.mockReturnValue({
      server: { health: mocks.health },
      close: mocks.close,
    })
  })

  it('keeps first connection as a forward-only root page', () => {
    render(<SetupScreen onComplete={vi.fn()} />)

    expect(screen.getByRole('heading', { name: '连接 BeeCodeAI Server' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '返回' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Server 地址')).toHaveValue('http://localhost:9630')
  })

  it('prefills the current address and exposes one return action while switching', () => {
    mocks.getServerUrl.mockReturnValue('https://server.example.test')
    const onCancel = vi.fn()
    render(<SetupScreen onComplete={vi.fn()} onCancel={onCancel} />)

    expect(screen.getByRole('heading', { name: '更换 Server' })).toBeInTheDocument()
    expect(screen.getByLabelText('Server 地址')).toHaveValue('https://server.example.test')
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(onCancel).toHaveBeenCalledOnce()
  })

  it('submits the normalized address only after a successful health check', async () => {
    const onComplete = vi.fn()
    render(<SetupScreen onComplete={onComplete} onCancel={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('Server 地址'), {
      target: { value: ' https://next.example.test/ ' },
    })

    fireEvent.click(screen.getByRole('button', { name: '连接' }))

    await waitFor(() => expect(onComplete).toHaveBeenCalledWith('https://next.example.test'))
    expect(mocks.health).toHaveBeenCalledOnce()
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('does not submit when the health check fails', async () => {
    mocks.health.mockRejectedValue(new Error('Server unavailable'))
    const onComplete = vi.fn()
    render(<SetupScreen onComplete={onComplete} onCancel={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '连接' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Server unavailable')
    expect(onComplete).not.toHaveBeenCalled()
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('ignores a successful health result that arrives after cancellation', async () => {
    let finishHealth: () => void = () => undefined
    mocks.health.mockReturnValue(
      new Promise((resolve) => {
        finishHealth = () => resolve({ initialized: true })
      }),
    )
    const onComplete = vi.fn()
    const onCancel = vi.fn()
    render(<SetupScreen onComplete={onComplete} onCancel={onCancel} />)

    fireEvent.click(screen.getByRole('button', { name: '连接' }))
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    finishHealth()

    await waitFor(() => expect(mocks.close).toHaveBeenCalledOnce())
    expect(onCancel).toHaveBeenCalledOnce()
    expect(onComplete).not.toHaveBeenCalled()
  })
})
