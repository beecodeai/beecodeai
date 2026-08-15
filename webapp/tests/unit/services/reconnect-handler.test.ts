import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionStatus } from '@/lib/sdk/index.js'

const refreshAppData = vi.fn()
const relayRegistry = { interruptAll: vi.fn(), resumeAll: vi.fn() }
vi.mock('@/services/app-data.js', () => ({ refreshAppData }))
vi.mock('@/services/subscription-registry.js', () => ({ subscriptionRegistry: relayRegistry }))

let statusCallback: ((status: ConnectionStatus) => void) | null = null
const client = {
  onStatus: vi.fn((cb: (s: ConnectionStatus) => void) => {
    statusCallback = cb
    return () => {
      statusCallback = null
    }
  }),
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
  statusCallback = null
  refreshAppData.mockResolvedValue(undefined)
  relayRegistry.resumeAll.mockResolvedValue(undefined)
})

describe('ReconnectHandler', () => {
  it('marks relay subscriptions interrupted on disconnect', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    expect(relayRegistry.interruptAll).toHaveBeenCalledTimes(1)
  })

  it('uses the same global App refresh after reconnect and then resumes relays', async () => {
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    expect(refreshAppData).not.toHaveBeenCalled()

    statusCallback?.('disconnected')
    statusCallback?.('connected')
    await flush()

    expect(refreshAppData).toHaveBeenCalledTimes(1)
    expect(relayRegistry.resumeAll).toHaveBeenCalledTimes(1)
  })

  it('keeps reconnect failures contained instead of producing an unhandled rejection', async () => {
    refreshAppData.mockRejectedValue(new Error('snapshot refresh unavailable'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { initReconnectHandler } = await import('@/services/reconnect-handler.js')
    initReconnectHandler(client)
    statusCallback?.('connected')
    statusCallback?.('disconnected')
    statusCallback?.('connected')
    await flush()

    expect(warn).toHaveBeenCalledWith(
      '[Reconnect] global App refresh failed',
      expect.objectContaining({ message: 'snapshot refresh unavailable' }),
    )
    warn.mockRestore()
  })
})
