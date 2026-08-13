import { renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppState } from '@/hooks/use-app-state'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  getClient: vi.fn(),
  initClient: vi.fn(),
  ensureConnected: vi.fn(),
  health: vi.fn(),
  fetchComputers: vi.fn(),
}))

vi.mock('@/services/server-url', () => ({ getServerUrl: mocks.getServerUrl }))
vi.mock('@/services/agent-client', () => ({
  getClient: mocks.getClient,
  initClient: mocks.initClient,
  ensureConnected: mocks.ensureConnected,
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: {
    getState: () => ({ fetchComputers: mocks.fetchComputers }),
  },
}))

describe('useAppState Server bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getServerUrl.mockReturnValue('http://server.test')
    mocks.getClient.mockReturnValue({ server: { health: mocks.health } })
    mocks.health.mockResolvedValue({ ok: true })
    mocks.fetchComputers.mockResolvedValue(undefined)
    mocks.ensureConnected.mockResolvedValue(undefined)
  })

  it('connects the Server WebSocket and loads the Computer snapshot before becoming ready', async () => {
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(mocks.health).toHaveBeenCalledOnce()
    expect(mocks.fetchComputers).toHaveBeenCalledOnce()
    expect(mocks.ensureConnected).toHaveBeenCalledOnce()
  })

  it('keeps the HTTP product usable when the optional realtime connection is initially unavailable', async () => {
    mocks.ensureConnected.mockRejectedValue(new Error('websocket unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.error).toBeNull()
  })

  it('shows an initialization error when a central snapshot cannot be loaded', async () => {
    mocks.fetchComputers.mockRejectedValue(new Error('computer snapshot unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('computer snapshot unavailable')
  })
})
