import { Capacitor, registerPlugin } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'

interface KeychainPlugin {
  get(options: { account: string }): Promise<{ value: string | null }>
  set(options: { account: string; value: string }): Promise<void>
  remove(options: { account: string }): Promise<void>
}

const Keychain = registerPlugin<KeychainPlugin>('HumanSessionKeychain')
const PREFIX = 'beecodeai.humanSession:'

function key(origin: string): string {
  return `${PREFIX}${new URL(origin).origin}`
}

export const humanSessionStore = {
  async get(origin: string): Promise<string | null> {
    const storageKey = key(origin)
    if (!Capacitor.isNativePlatform()) return localStorage.getItem(storageKey)
    if (Capacitor.getPlatform() === 'ios')
      return (await Keychain.get({ account: storageKey })).value
    return (await Preferences.get({ key: storageKey })).value
  },

  async set(origin: string, token: string): Promise<void> {
    const storageKey = key(origin)
    if (!Capacitor.isNativePlatform()) {
      localStorage.setItem(storageKey, token)
      return
    }
    if (Capacitor.getPlatform() === 'ios') await Keychain.set({ account: storageKey, value: token })
    else await Preferences.set({ key: storageKey, value: token })
  },

  async remove(origin: string): Promise<void> {
    const storageKey = key(origin)
    if (!Capacitor.isNativePlatform()) {
      localStorage.removeItem(storageKey)
      return
    }
    if (Capacitor.getPlatform() === 'ios') await Keychain.remove({ account: storageKey })
    else await Preferences.remove({ key: storageKey })
  },
}
