import { beforeEach, describe, expect, it, vi } from 'vitest'
import { openGiteaSso } from '@/utils/open-gitea-sso'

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
