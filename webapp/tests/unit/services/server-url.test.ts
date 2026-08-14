import { beforeEach, describe, expect, it } from 'vitest'
import { STORAGE_KEYS } from '@/constants/config'
import {
  clearServerUrl,
  getServerUrl,
  normalizeServerUrl,
  setServerUrl,
} from '@/services/server-url'

describe('Server URL identity', () => {
  beforeEach(() => localStorage.clear())

  it.each([
    ['http://localhost:9630/', 'http://localhost:9630'],
    ['https://server.example.com', 'https://server.example.com'],
    [' https://server.example.com:8443/ ', 'https://server.example.com:8443'],
    ['https://user:pass@server.example.com/', 'https://server.example.com'],
  ])('normalizes %s', (input, expected) => {
    expect(normalizeServerUrl(input)).toBe(expected)
  })

  it.each([
    'localhost:9630',
    'ftp://server.example.com',
    'https://server.example.com/path',
    'https://server.example.com?daemon=x',
    'https://server.example.com/#fragment',
  ])('rejects invalid server URL %s', (input) => {
    expect(() => normalizeServerUrl(input)).toThrow('Server 地址')
  })

  it('persists only SERVER_URL and never reads legacy DAEMON_URL', () => {
    localStorage.setItem('beecodeai_v5_daemon_url', 'legacy:9628')
    expect(getServerUrl()).toBeNull()

    setServerUrl('http://server.test:9630/')
    expect(localStorage.getItem(STORAGE_KEYS.SERVER_URL)).toBe('http://server.test:9630')
    expect(getServerUrl()).toBe('http://server.test:9630')

    clearServerUrl()
    expect(getServerUrl()).toBeNull()
  })
})
