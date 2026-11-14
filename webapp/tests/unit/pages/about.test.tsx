import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  buildId: '20260816051456-6a335a4155d9' as string | undefined,
  serverBuild: {
    state: 'ready' as 'loading' | 'unavailable' | 'ready',
    buildId: '20260816051456-server',
    deployment: 'prod' as string | null | undefined,
  },
  copy: vi.fn(),
  localRuntime: { enabled: false },
  isTauri: vi.fn(),
  updateStatus: vi.fn(),
}))

vi.mock('@/lib/build-id', () => ({
  get buildId() {
    return mocks.buildId
  },
}))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    serverBuild: mocks.serverBuild,
  }),
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mocks.copy, copied: false }),
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => mocks.localRuntime.enabled,
}))
vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    updateStatus: mocks.updateStatus,
    checkUpdate: vi.fn(),
    downloadUpdate: vi.fn(),
    applyUpdate: vi.fn(),
  },
}))

import { AboutPage } from '@/pages/about'

describe('About page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.buildId = '20260816051456-6a335a4155d9'
    mocks.serverBuild = { state: 'ready', buildId: '20260816051456-server' }
    // 用例中途失败也要复位，避免污染后续用例
    mocks.localRuntime.enabled = false
    mocks.isTauri.mockReturnValue(false)
    mocks.updateStatus.mockResolvedValue({
      supported: true,
      feedConfigured: true,
      feedErrorKind: null,
      pendingVersion: null,
    })
  })

  it('shows the desktop update row but not the host mobile update row', async () => {
    mocks.isTauri.mockReturnValue(true)
    const { rerender } = render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(await screen.findByText('客户端更新')).toBeInTheDocument()
    await waitFor(() => expect(mocks.updateStatus).toHaveBeenCalled())

    mocks.localRuntime.enabled = true
    rerender(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('客户端更新')).not.toBeInTheDocument()
  })

  it('shows local and Server build identities in one two-row list', () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('客户端')).toBeInTheDocument()
    expect(screen.getByText('服务器')).toBeInTheDocument()
    expect(screen.getByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    expect(screen.getByText('20260816051456-server')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '关于' })).toBeInTheDocument()
    // 第一份列表是版本行；下载区是另一份列表
    expect(screen.getAllByRole('list')[0]?.children).toHaveLength(2)
    // 长 build id 用 12px 右对齐折行；窄屏两行、宽屏一行
    expect(screen.getByText('20260816051456-6a335a4155d9')).toHaveClass(
      'text-xs',
      'text-scroll',
      'text-right',
    )
    expect(screen.getByText('20260816051456-server')).toHaveClass(
      'text-xs',
      'text-scroll',
      'text-right',
    )
  })

  it('copies the client and Server build ids from the row icons', () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '复制客户端版本号' }))
    expect(mocks.copy).toHaveBeenCalledWith('20260816051456-6a335a4155d9')

    fireEvent.click(screen.getByRole('button', { name: '复制服务器版本号' }))
    expect(mocks.copy).toHaveBeenCalledWith('20260816051456-server')
    expect(screen.queryByText('复制')).not.toBeInTheDocument()
  })

  it('hides the copy action for rows without a real build id', () => {
    mocks.buildId = undefined
    mocks.serverBuild = { state: 'unavailable' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.queryByRole('button', { name: /复制/ })).not.toBeInTheDocument()
  })

  it.each([
    ['prod', '艺爪编程'],
    ['v6', '艺爪编程V6'],
    ['acceptance', '艺爪编程ACCEPTANCE'],
    [null, '艺爪编程'],
  ] as const)('shows the product name for Server deployment %s', (deployment, name) => {
    mocks.serverBuild = { state: 'ready', buildId: '20260816051456-server', deployment }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText(name)).toBeInTheDocument()
  })

  it('falls back to the plain product name while the Server is unavailable', () => {
    mocks.serverBuild = { state: 'unavailable' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('艺爪编程')).toBeInTheDocument()
  })

  it('always shows a local development build without requiring Server data', () => {
    mocks.buildId = undefined
    mocks.serverBuild = { state: 'unavailable' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('开发构建')).toBeInTheDocument()
    expect(screen.getByText('不可用')).toBeInTheDocument()
  })

  it('主机版显示「艺爪编程主机」，且不渲染会 404 的下载区', () => {
    mocks.localRuntime.enabled = true
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('艺爪编程主机')).toBeInTheDocument()
    expect(screen.queryByText('下载')).not.toBeInTheDocument()
  })
})
