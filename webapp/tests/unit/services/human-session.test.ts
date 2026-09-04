import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isNativePlatform: vi.fn(() => false),
  getPlatform: vi.fn(() => 'web'),
  keychain: {
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
  },
  preferences: {
    get: vi.fn(),
    set: vi.fn(),
    remove: vi.fn(),
  },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: mocks.isNativePlatform,
    getPlatform: mocks.getPlatform,
  },
  registerPlugin: vi.fn(() => mocks.keychain),
}))

vi.mock('@capacitor/preferences', () => ({ Preferences: mocks.preferences }))

import { humanSessionStore } from '@/services/human-session'

const origin = 'https://server.example:9630/path?ignored=1'
const storageKey = 'beecodeai.humanSession:https://server.example:9630'

describe('humanSessionStore', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.clearAllMocks()
    mocks.isNativePlatform.mockReturnValue(false)
    mocks.getPlatform.mockReturnValue('web')
  })

  it('stores only the raw token in Web localStorage under the normalized Server origin', async () => {
    await humanSessionStore.set(origin, 'session-token')

    expect(localStorage.getItem(storageKey)).toBe('session-token')
    await expect(humanSessionStore.get(origin)).resolves.toBe('session-token')
    await humanSessionStore.remove(origin)
    expect(localStorage.getItem(storageKey)).toBeNull()
  })

  it('uses Preferences on Android', async () => {
    mocks.isNativePlatform.mockReturnValue(true)
    mocks.getPlatform.mockReturnValue('android')
    mocks.preferences.get.mockResolvedValue({ value: 'android-token' })

    await expect(humanSessionStore.get(origin)).resolves.toBe('android-token')
    await humanSessionStore.set(origin, 'next-token')
    await humanSessionStore.remove(origin)

    expect(mocks.preferences.get).toHaveBeenCalledWith({ key: storageKey })
    expect(mocks.preferences.set).toHaveBeenCalledWith({ key: storageKey, value: 'next-token' })
    expect(mocks.preferences.remove).toHaveBeenCalledWith({ key: storageKey })
    expect(mocks.keychain.get).not.toHaveBeenCalled()
  })

  it('uses the iOS generic-password Keychain plugin', async () => {
    mocks.isNativePlatform.mockReturnValue(true)
    mocks.getPlatform.mockReturnValue('ios')
    mocks.keychain.get.mockResolvedValue({ value: 'ios-token' })

    await expect(humanSessionStore.get(origin)).resolves.toBe('ios-token')
    await humanSessionStore.set(origin, 'next-token')
    await humanSessionStore.remove(origin)

    expect(mocks.keychain.get).toHaveBeenCalledWith({ account: storageKey })
    expect(mocks.keychain.set).toHaveBeenCalledWith({ account: storageKey, value: 'next-token' })
    expect(mocks.keychain.remove).toHaveBeenCalledWith({ account: storageKey })
    expect(mocks.preferences.get).not.toHaveBeenCalled()
  })

  it('orders remove before a new set for the same Server origin', async () => {
    mocks.isNativePlatform.mockReturnValue(true)
    mocks.getPlatform.mockReturnValue('ios')
    let finishRemove: () => void = () => undefined
    mocks.keychain.remove.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRemove = resolve
      }),
    )

    const removing = humanSessionStore.remove(origin)
    const saving = humanSessionStore.set(origin, 'new-token')
    await Promise.resolve()
    expect(mocks.keychain.set).not.toHaveBeenCalled()

    finishRemove()
    await Promise.all([removing, saving])
    expect(mocks.keychain.remove.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.keychain.set.mock.invocationCallOrder[0],
    )
  })

  it('does not block another Server origin behind token cleanup', async () => {
    mocks.isNativePlatform.mockReturnValue(true)
    mocks.getPlatform.mockReturnValue('android')
    let finishRemove: () => void = () => undefined
    mocks.preferences.remove.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishRemove = resolve
      }),
    )

    const removing = humanSessionStore.remove(origin)
    await humanSessionStore.set('https://other.example', 'other-token')

    expect(mocks.preferences.set).toHaveBeenCalledWith({
      key: 'beecodeai.humanSession:https://other.example',
      value: 'other-token',
    })
    finishRemove()
    await removing
  })
})
