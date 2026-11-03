import { describe, expect, it } from 'vitest'
import { resolveNativeBackAction, resolveRootBackAction } from '@/navigation/native-back-policy'

describe('native Android back policy', () => {
  it.each(['/about', '/version'])('returns from %s to its explicit product parent', (pathname) => {
    expect(resolveNativeBackAction({ pathname, appStatus: 'ready', canGoBack: true })).toBe(
      'version-parent',
    )
  })

  it.each(['init', 'setup', 'loading', 'error'] as const)(
    'treats the %s bootstrap screen as a root screen',
    (appStatus) => {
      expect(resolveNativeBackAction({ pathname: '/agents', appStatus, canGoBack: true })).toBe(
        'root',
      )
    },
  )

  // /local 是在非 ready 状态被推入的（开始使用 / 领取登录页），返回要按推入页处理。
  it.each(['setup', 'bootstrap', 'login', 'ready'] as const)(
    'goes back in history for /local while %s',
    (appStatus) => {
      expect(resolveNativeBackAction({ pathname: '/local', appStatus, canGoBack: true })).toBe(
        'history-back',
      )
      expect(
        resolveNativeBackAction({ pathname: '/local/leave', appStatus, canGoBack: true }),
      ).toBe('history-back')
    },
  )

  it('hands /local back to the gate when there is no history', () => {
    expect(
      resolveNativeBackAction({ pathname: '/local', appStatus: 'setup', canGoBack: false }),
    ).toBe('local-exit')
  })

  it('cancels a reversible Server switch before applying setup root behavior', () => {
    expect(
      resolveNativeBackAction({
        pathname: '/settings',
        appStatus: 'setup',
        canGoBack: false,
        setupCanGoBack: true,
      }),
    ).toBe('setup-cancel')
  })

  it('treats ready home as root even when WebView history can go back', () => {
    expect(
      resolveNativeBackAction({ pathname: '/home', appStatus: 'ready', canGoBack: true }),
    ).toBe('root')
  })

  it('uses WebView history for a ready child page when available', () => {
    expect(
      resolveNativeBackAction({ pathname: '/agents/1', appStatus: 'ready', canGoBack: true }),
    ).toBe('history-back')
  })

  it('falls back to root behavior for a ready child page without history', () => {
    expect(
      resolveNativeBackAction({ pathname: '/agents/1', appStatus: 'ready', canGoBack: false }),
    ).toBe('root')
  })
})

describe('root Android back policy', () => {
  it('minimizes on the first back press', () => {
    expect(resolveRootBackAction({ lastBackTime: null, now: 10_000 })).toEqual({
      action: 'minimize',
      lastBackTime: 10_000,
    })
  })

  it('exits when back is pressed again within two seconds', () => {
    expect(resolveRootBackAction({ lastBackTime: 10_000, now: 11_999 })).toEqual({
      action: 'exit',
      lastBackTime: 10_000,
    })
  })

  it('starts a new minimize window after two seconds', () => {
    expect(resolveRootBackAction({ lastBackTime: 10_000, now: 12_000 })).toEqual({
      action: 'minimize',
      lastBackTime: 12_000,
    })
  })
})
