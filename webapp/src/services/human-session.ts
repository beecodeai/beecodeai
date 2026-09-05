import { Capacitor, registerPlugin } from '@capacitor/core'
import { Preferences } from '@capacitor/preferences'

interface KeychainPlugin {
  get(options: { account: string }): Promise<{ value: string | null }>
  set(options: { account: string; value: string }): Promise<void>
  remove(options: { account: string }): Promise<void>
}

const Keychain = registerPlugin<KeychainPlugin>('HumanSessionKeychain')
const PREFIX = 'beecodeai.humanSession:'
const mutationTails = new Map<string, Promise<void>>()

function key(origin: string): string {
  return `${PREFIX}${new URL(origin).origin}`
}

function enqueueMutation(storageKey: string, mutation: () => Promise<void>): Promise<void> {
  const previous = mutationTails.get(storageKey) ?? Promise.resolve()
  const operation = previous.catch(() => undefined).then(mutation)
  const tail = operation.catch(() => undefined)
  mutationTails.set(storageKey, tail)
  void tail.finally(() => {
    if (mutationTails.get(storageKey) === tail) mutationTails.delete(storageKey)
  })
  return operation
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
    return enqueueMutation(storageKey, async () => {
      if (!Capacitor.isNativePlatform()) {
        localStorage.setItem(storageKey, token)
        return
      }
      if (Capacitor.getPlatform() === 'ios')
        await Keychain.set({ account: storageKey, value: token })
      else await Preferences.set({ key: storageKey, value: token })
    })
  },

  async remove(origin: string): Promise<void> {
    const storageKey = key(origin)
    return enqueueMutation(storageKey, async () => {
      if (!Capacitor.isNativePlatform()) {
        localStorage.removeItem(storageKey)
        return
      }
      if (Capacitor.getPlatform() === 'ios') await Keychain.remove({ account: storageKey })
      else await Preferences.remove({ key: storageKey })
    })
  },
}
