import { beforeEach, describe, expect, it } from 'vitest'
import { readServerId, readStartupState, rememberServerId } from '@/services/server-identity'

describe('server identity for client/start', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('reports noServer when the client has no server address', async () => {
    expect(await readStartupState(null)).toBe('noServer')
    expect(readServerId(null)).toBeNull()
  })

  it('reports signedOut when a server is configured without a session token', async () => {
    expect(await readStartupState(window.location.origin)).toBe('signedOut')
  })

  it('reports signedIn when the server has a session token', async () => {
    window.localStorage.setItem(`beecodeai.humanSession:${window.location.origin}`, 'token')
    expect(await readStartupState(window.location.origin)).toBe('signedIn')
  })

  it('caches the server id per origin so switching servers cannot cross over', () => {
    rememberServerId('http://a.example', 'a'.repeat(32))
    rememberServerId('http://b.example', 'b'.repeat(32))
    expect(readServerId('http://a.example')).toBe('a'.repeat(32))
    expect(readServerId('http://b.example')).toBe('b'.repeat(32))
    expect(readServerId('http://c.example')).toBeNull()
  })

  it('ignores empty server ids and unusable urls', () => {
    rememberServerId('http://a.example', null)
    expect(readServerId('http://a.example')).toBeNull()
    rememberServerId('not a url', 'a'.repeat(32))
    expect(readServerId('not a url')).toBeNull()
  })
})
