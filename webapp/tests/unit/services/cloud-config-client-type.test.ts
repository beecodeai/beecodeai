import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isCapacitor: vi.fn(),
  isTauri: vi.fn(),
  hasLocalRuntime: vi.fn(),
  getServerUrl: vi.fn(),
  sessionGet: vi.fn(),
  postPublicJson: vi.fn(),
}))

vi.mock('@/utils/platform', () => ({
  isCapacitor: mocks.isCapacitor,
  isTauri: mocks.isTauri,
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: mocks.hasLocalRuntime,
}))
vi.mock('@/services/server-url', () => ({
  getServerUrl: mocks.getServerUrl,
}))
vi.mock('@/services/human-session', () => ({
  humanSessionStore: { get: mocks.sessionGet },
}))
vi.mock('@/lib/sdk/http-transport', () => ({
  postPublicJson: mocks.postPublicJson,
}))

import { buildClientStartPayload } from '@/services/cloud-config'

const SERVER_URL = 'http://server.test'

describe('client/start identity', () => {
  beforeEach(() => {
    window.localStorage.clear()
    vi.clearAllMocks()
    mocks.isCapacitor.mockReturnValue(false)
    mocks.isTauri.mockReturnValue(false)
    mocks.hasLocalRuntime.mockReturnValue(false)
    mocks.getServerUrl.mockReturnValue(SERVER_URL)
    mocks.sessionGet.mockResolvedValue(null)
  })

  it('reports web / desktop / android / androidHost', async () => {
    await expect(buildClientStartPayload()).resolves.toMatchObject({ clientType: 'web' })

    mocks.isTauri.mockReturnValue(true)
    await expect(buildClientStartPayload()).resolves.toMatchObject({ clientType: 'desktop' })

    mocks.isTauri.mockReturnValue(false)
    mocks.isCapacitor.mockReturnValue(true)
    mocks.hasLocalRuntime.mockReturnValue(false)
    await expect(buildClientStartPayload()).resolves.toMatchObject({ clientType: 'android' })

    mocks.hasLocalRuntime.mockReturnValue(true)
    await expect(buildClientStartPayload()).resolves.toMatchObject({ clientType: 'androidHost' })
  })

  it('uses the cached server id without waiting for health', async () => {
    const serverId = 'a'.repeat(32)
    window.localStorage.setItem(`beecodeai.serverId:${SERVER_URL}`, serverId)
    vi.useFakeTimers()
    try {
      const payloadPromise = buildClientStartPayload(new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(1)
      await expect(payloadPromise).resolves.toMatchObject({ serverId })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reuses a successful health result and caches it', async () => {
    const serverId = 'b'.repeat(32)
    const payload = await buildClientStartPayload(Promise.resolve({ serverId }))
    expect(payload.serverId).toBe(serverId)
    expect(window.localStorage.getItem(`beecodeai.serverId:${SERVER_URL}`)).toBe(serverId)
  })

  it('reports null when health fails', async () => {
    const payload = await buildClientStartPayload(Promise.reject(new Error('health failed')))
    expect(payload.serverId).toBeNull()
  })

  it('reports null when health does not answer within two seconds', async () => {
    vi.useFakeTimers()
    try {
      const payloadPromise = buildClientStartPayload(new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(payloadPromise).resolves.toMatchObject({ serverId: null })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports noServer without waiting for health when there is no server address', async () => {
    mocks.getServerUrl.mockReturnValue(null)
    vi.useFakeTimers()
    try {
      const payloadPromise = buildClientStartPayload(new Promise(() => {}))
      await vi.advanceTimersByTimeAsync(1)
      await expect(payloadPromise).resolves.toMatchObject({
        serverId: null,
        startupState: 'noServer',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports signedIn when the current server has a session token', async () => {
    mocks.sessionGet.mockResolvedValue('token')
    await expect(buildClientStartPayload()).resolves.toMatchObject({ startupState: 'signedIn' })
  })
})
