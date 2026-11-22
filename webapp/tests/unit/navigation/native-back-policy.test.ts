import { describe, expect, it } from 'vitest'
import { resolveNativeBackAction, resolveRootBackAction } from '@/navigation/native-back-policy'

describe('native Android back policy', () => {
  // 关于页从帮助中心推入：有历史回帮助中心，没有历史也落到帮助中心，不回「我的」。
  it.each(['/about', '/version'])('goes back in history from %s', (pathname) => {
    expect(resolveNativeBackAction({ pathname, appStatus: 'ready', canGoBack: true })).toBe(
      'history-back',
    )
    expect(resolveNativeBackAction({ pathname, appStatus: 'login', canGoBack: true })).toBe(
      'history-back',
    )
  })

  it.each(['/about', '/version'])(
    'falls back to the help center from %s without history',
    (pathname) => {
      expect(resolveNativeBackAction({ pathname, appStatus: 'ready', canGoBack: false })).toBe(
        'about-parent',
      )
      expect(resolveNativeBackAction({ pathname, appStatus: 'login', canGoBack: false })).toBe(
        'about-parent',
      )
    },
  )

  it.each(['init', 'setup', 'loading', 'error'] as const)(
    'treats the %s bootstrap screen as a root screen',
    (appStatus) => {
      expect(resolveNativeBackAction({ pathname: '/agents', appStatus, canGoBack: true })).toBe(
        'root',
      )
    },
  )

  // /local 是「我的 → 本机」的推入页（主机版没有「离开服务器」页），返回按推入页处理。
  it.each(['setup', 'bootstrap', 'login', 'ready'] as const)(
    'goes back in history for /local while %s',
    (appStatus) => {
      expect(resolveNativeBackAction({ pathname: '/local', appStatus, canGoBack: true })).toBe(
        'history-back',
      )
    },
  )

  it('hands /local back to the gate when there is no history', () => {
    expect(
      resolveNativeBackAction({ pathname: '/local', appStatus: 'setup', canGoBack: false }),
    ).toBe('gate-entry')
  })

  // /diagnostics 在非 ready 时也能从关于页进入；系统返回有历史回上一屏，没有历史回登录。
  it.each(['setup', 'bootstrap', 'login', 'loading', 'error'] as const)(
    'goes back in history for /diagnostics while %s',
    (appStatus) => {
      expect(
        resolveNativeBackAction({ pathname: '/diagnostics', appStatus, canGoBack: true }),
      ).toBe('history-back')
    },
  )

  it('hands /diagnostics back to the gate when there is no history', () => {
    expect(
      resolveNativeBackAction({ pathname: '/diagnostics', appStatus: 'login', canGoBack: false }),
    ).toBe('gate-entry')
  })

  it('uses WebView history for /diagnostics once ready', () => {
    expect(
      resolveNativeBackAction({ pathname: '/diagnostics', appStatus: 'ready', canGoBack: true }),
    ).toBe('history-back')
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
