import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_KEYS } from '@/constants/config'
import {
  clearServerUrl,
  getServerUrl,
  normalizeServerUrl,
  setServerUrl,
} from '@/services/server-url'

describe('Server URL identity', () => {
  beforeEach(() => {
    clearServerUrl()
    localStorage.clear()
    vi.unstubAllEnvs()
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    delete (window as { Capacitor?: unknown }).Capacitor
    delete (globalThis as { isTauri?: unknown }).isTauri
  })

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
    expect(() => normalizeServerUrl(input)).toThrow('服务器地址')
  })

  it('defaults an unconfigured production Web browser to its own origin', () => {
    vi.stubEnv('PROD', true)
    expect(getServerUrl()).toBe(window.location.origin)
  })

  it('unconfigured dev page uses its own origin so requests go through the Vite proxy', () => {
    vi.stubEnv('PROD', false)
    expect(getServerUrl()).toBe(window.location.origin)
  })

  it('unconfigured dev Tauri window uses the devUrl origin (Vite proxy) too', () => {
    vi.stubEnv('PROD', false)
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    expect(getServerUrl()).toBe(window.location.origin)
  })

  it('keeps an unconfigured production Capacitor APP on Setup', () => {
    vi.stubEnv('PROD', true)
    ;(window as { Capacitor?: { isNativePlatform: () => boolean } }).Capacitor = {
      isNativePlatform: () => true,
    }

    expect(getServerUrl()).toBeNull()
  })

  it('desktop Tauri without a saved URL does not fall back to the webview origin', () => {
    vi.stubEnv('PROD', true)
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    expect(getServerUrl()).toBeNull()
  })

  it('desktop Tauri still returns an already saved URL', () => {
    vi.stubEnv('PROD', true)
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    setServerUrl('https://server.example.com/')
    expect(getServerUrl()).toBe('https://server.example.com')
  })

  it('persists only SERVER_URL and never reads legacy DAEMON_URL', () => {
    // 只验证存储读写：用生产态桌面壳做「未保存时为 null」的基线（浏览器任何模式都会回落到自身 origin）。
    vi.stubEnv('PROD', true)
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    localStorage.setItem('beecodeai_v5_daemon_url', 'legacy:9628')
    expect(getServerUrl()).toBeNull()

    setServerUrl('http://server.test:9630/')
    expect(localStorage.getItem(STORAGE_KEYS.SERVER_URL)).toBe('http://server.test:9630')
    expect(getServerUrl()).toBe('http://server.test:9630')

    clearServerUrl()
    expect(getServerUrl()).toBeNull()
  })
})
