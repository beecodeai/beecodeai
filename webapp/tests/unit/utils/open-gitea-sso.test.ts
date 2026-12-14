import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { openGiteaLink, openGiteaSso, openPullRequestLink } from '@/utils/open-gitea-sso'

const {
  ssoTicketMock,
  syncSelfMock,
  openInWebViewMock,
  addListenerMock,
  removeMock,
  openLinkMock,
  isCapacitorMock,
} = vi.hoisted(() => ({
  ssoTicketMock: vi.fn(),
  syncSelfMock: vi.fn(),
  openInWebViewMock: vi.fn(),
  addListenerMock: vi.fn(),
  removeMock: vi.fn(),
  openLinkMock: vi.fn(),
  isCapacitorMock: vi.fn(),
}))

vi.mock('@/utils/platform', () => ({ isCapacitor: isCapacitorMock }))
vi.mock('@/utils/open-link', () => ({
  openLink: openLinkMock,
  getWebViewOptions: vi.fn().mockResolvedValue({}),
}))
vi.mock('@capacitor/inappbrowser', () => ({
  InAppBrowser: { openInWebView: openInWebViewMock, addListener: addListenerMock },
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ gitea: { ssoTicket: ssoTicketMock, syncSelf: syncSelfMock } }),
}))

let closed: (() => void) | null = null

beforeEach(() => {
  vi.clearAllMocks()
  closed = null
  ssoTicketMock.mockResolvedValue({ url: 'https://gitea.example.test' })
  syncSelfMock.mockResolvedValue({ teams: 1, joined: 1, pending: false, error: null })
  removeMock.mockResolvedValue(undefined)
  addListenerMock.mockImplementation(async (_event: string, callback: () => void) => {
    closed = callback
    return { remove: removeMock }
  })
  openInWebViewMock.mockResolvedValue(undefined)
  openLinkMock.mockResolvedValue(undefined)
  isCapacitorMock.mockReturnValue(true)
})

describe('openGiteaSso', () => {
  it('Capacitor：关闭 WebView 后调 syncSelf 兜底，打开时不调', async () => {
    const result = await openGiteaSso()
    expect(result).toBe('opened')
    expect(openInWebViewMock).toHaveBeenCalledOnce()
    expect(syncSelfMock).not.toHaveBeenCalled()

    closed?.()
    expect(removeMock).toHaveBeenCalled()
    expect(syncSelfMock).toHaveBeenCalledOnce()
  })

  it('Capacitor：打开失败移除 browserClosed 监听', async () => {
    openInWebViewMock.mockRejectedValue(new Error('open failed'))
    const result = await openGiteaSso()
    expect(result).toBe('failed')
    expect(removeMock).toHaveBeenCalled()
    expect(syncSelfMock).not.toHaveBeenCalled()
  })

  it('Web：只走 openLink，不挂 Capacitor 监听', async () => {
    isCapacitorMock.mockReturnValue(false)
    const result = await openGiteaSso()
    expect(result).toBe('opened')
    expect(openLinkMock).toHaveBeenCalledWith('https://gitea.example.test')
    expect(addListenerMock).not.toHaveBeenCalled()
    expect(syncSelfMock).not.toHaveBeenCalled()
  })
})

describe('openGiteaLink', () => {
  const target = 'https://gitea.example.test/beecodeai/repo/pulls/1?tab=files'
  const ticketUrl = 'https://center.test/oauth/sso?ticket=abc'

  it('Capacitor：用 returnTo 取 ticket，在 App 内 WebView 打开；关闭后 syncSelf', async () => {
    ssoTicketMock.mockResolvedValue({ url: ticketUrl })
    await openGiteaLink(target)

    expect(ssoTicketMock).toHaveBeenCalledWith(target)
    expect(openInWebViewMock).toHaveBeenCalledWith(expect.objectContaining({ url: ticketUrl }))
    closed?.()
    expect(syncSelfMock).toHaveBeenCalledOnce()
  })

  it('Web：打开交接 URL', async () => {
    isCapacitorMock.mockReturnValue(false)
    ssoTicketMock.mockResolvedValue({ url: ticketUrl })

    await openGiteaLink(target)

    expect(openLinkMock).toHaveBeenCalledWith(ticketUrl)
    expect(addListenerMock).not.toHaveBeenCalled()
  })

  it('SSO 未配置：直接打开目标', async () => {
    ssoTicketMock.mockRejectedValue(new SdkError('not configured', 503, 'OidcNotConfigured'))

    await openGiteaLink(target)

    expect(openLinkMock).toHaveBeenCalledWith(target)
    expect(openInWebViewMock).not.toHaveBeenCalled()
  })

  it('外部 Gitea（InvalidParams）：直接打开目标', async () => {
    ssoTicketMock.mockRejectedValue(new SdkError('not built-in', 400, 'InvalidParams'))

    await openGiteaLink(target)

    expect(openLinkMock).toHaveBeenCalledWith(target)
    expect(openInWebViewMock).not.toHaveBeenCalled()
  })

  it('非预期异常：提示且不打开', async () => {
    ssoTicketMock.mockRejectedValue(new Error('boom'))

    await openGiteaLink(target)

    expect(openLinkMock).not.toHaveBeenCalled()
    expect(openInWebViewMock).not.toHaveBeenCalled()
  })
})

describe('openPullRequestLink', () => {
  it('Gitea 平台走 SSO', async () => {
    const target = 'https://gitea.example.test/beecodeai/repo/pulls/1'
    ssoTicketMock.mockResolvedValue({ url: 'https://center.test/oauth/sso?ticket=x' })

    await openPullRequestLink({ href: target, platform: 'gitea' })

    expect(ssoTicketMock).toHaveBeenCalledWith(target)
  })

  it('其它平台直接打开', async () => {
    const target = 'https://github.com/acme/repo/pull/1'

    await openPullRequestLink({ href: target, platform: 'github' })

    expect(openLinkMock).toHaveBeenCalledWith(target)
    expect(ssoTicketMock).not.toHaveBeenCalled()
  })
})
