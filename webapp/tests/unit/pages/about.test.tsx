import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const SERVER_BUILD = '20260816051456-7d3f2a91b4c8'
const LATEST_BUILD = '20261114095512-3c9b7e21d4a6'

const mocks = vi.hoisted(() => ({
  buildId: '20260816051456-6a335a4155d9' as string | undefined,
  serverBuild: {
    state: 'ready' as 'loading' | 'unavailable' | 'ready',
    buildId: '20260816051456-7d3f2a91b4c8',
    deployment: 'prod' as string | null | undefined,
  },
  cloud: {
    manifest: null as null | { latestBuildId?: string | null },
    status: 'ready' as 'loading' | 'ready' | 'failed',
  },
  copy: vi.fn(),
  localRuntime: { enabled: false },
  isTauri: vi.fn(),
  isMacosTauri: vi.fn(() => false),
  updateStatus: vi.fn(),
}))

vi.mock('@/lib/build-id', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/build-id')>()
  return {
    ...actual,
    get buildId() {
      return mocks.buildId
    },
  }
})
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    serverBuild: mocks.serverBuild,
  }),
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mocks.copy, copied: false }),
}))
vi.mock('@/services/cloud-config', () => ({
  useCloudConfig: () => mocks.cloud,
}))
vi.mock('@/services/local-runtime', () => ({
  hasLocalRuntime: () => mocks.localRuntime.enabled,
}))
vi.mock('@/utils/platform', () => ({
  isTauri: mocks.isTauri,
  isMacosTauri: mocks.isMacosTauri,
}))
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
    mocks.serverBuild = { state: 'ready', buildId: '20260816051456-7d3f2a91b4c8' }
    mocks.cloud = { manifest: null, status: 'ready' }
    // 用例中途失败也要复位，避免污染后续用例
    mocks.localRuntime.enabled = false
    mocks.isTauri.mockReturnValue(false)
    mocks.isMacosTauri.mockReturnValue(false)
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
    expect(screen.getByText('20260816051456-7d3f2a91b4c8')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '关于' })).toBeInTheDocument()
    // 第一份列表是版本行；下载区是另一份列表
    expect(screen.getAllByRole('list')[0]?.children).toHaveLength(2)
    // 长 build id 用 12px 右对齐折行；窄屏两行、宽屏一行
    expect(screen.getByText('20260816051456-6a335a4155d9')).toHaveClass(
      'text-xs',
      'text-scroll',
      'text-right',
    )
    expect(screen.getByText('20260816051456-7d3f2a91b4c8')).toHaveClass(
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
    expect(mocks.copy).toHaveBeenCalledWith('20260816051456-7d3f2a91b4c8')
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
    mocks.serverBuild = { state: 'ready', buildId: '20260816051456-7d3f2a91b4c8', deployment }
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

  it('shows the Server update row when the latest release is newer', () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('服务器更新')).toBeInTheDocument()
    expect(screen.getByText('有新版本可用，需要管理员更新。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '如何更新服务器' })).toBeInTheDocument()
  })

  it('hides the Server update row while the manifest is loading', () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'loading' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()
  })

  it('uses cached latestBuildId after the manifest request failed', () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'failed' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('服务器更新')).toBeInTheDocument()
  })

  it('shows up-to-date when the Server build matches the latest release', () => {
    mocks.cloud = { manifest: { latestBuildId: SERVER_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('服务器更新')).toBeInTheDocument()
    expect(screen.getByText('已是最新版本。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '如何更新服务器' })).not.toBeInTheDocument()
  })

  it('opens the Server update dialog with versions and admin guidance', async () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '如何更新服务器' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('更新服务器')).toBeInTheDocument()
    expect(within(dialog).getByText(SERVER_BUILD)).toBeInTheDocument()
    expect(within(dialog).getByText(LATEST_BUILD)).toBeInTheDocument()
    expect(within(dialog).getByText(/请联系服务器管理员更新/)).toBeInTheDocument()
    expect(within(dialog).getByText(/配置和数据会保留/)).toBeInTheDocument()
    expect(within(dialog).getByText(/运行中的任务会短暂中断/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }))
    // 手机壳是 vaul 抽屉：关闭后保留节点并标记 closed（动画结束后才卸载），断言状态而不是移除。
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'))
  })

  it('moves focus into the dialog and back to the trigger', async () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    const trigger = screen.getByRole('button', { name: '如何更新服务器' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog')
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))

    fireEvent.click(within(dialog).getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(dialog).toHaveAttribute('data-state', 'closed'))
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('shows both update rows in the desktop app', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText('客户端更新')).toBeInTheDocument()
    expect(screen.getByText('服务器更新')).toBeInTheDocument()
    expect(screen.getByText('如何更新')).toBeInTheDocument()
  })

  it('hides the client update row on macOS desktop but keeps the Server update row', () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.isMacosTauri.mockReturnValue(true)
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.queryByText('客户端更新')).not.toBeInTheDocument()
    expect(screen.getByText('服务器更新')).toBeInTheDocument()
    expect(mocks.updateStatus).not.toHaveBeenCalled()
  })

  it('hides the Server update row when the comparison is not actionable', () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    const { rerender } = render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('服务器更新')).toBeInTheDocument()

    // 当前构建比云端最新还新（自建/开发构建）：不提示落后
    mocks.cloud = { manifest: { latestBuildId: '20260101000000-aaaaaaaaaaaa' }, status: 'ready' }
    rerender(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()

    // latest 非 canonical：不比较
    mocks.cloud = { manifest: { latestBuildId: '20261114095512-server' }, status: 'ready' }
    rerender(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()

    // 没有 latestBuildId：不显示
    mocks.cloud = { manifest: {}, status: 'ready' }
    rerender(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()
  })

  it('hides the Server update row when serverBuild is unavailable or it is the host version', () => {
    mocks.cloud = { manifest: { latestBuildId: LATEST_BUILD }, status: 'ready' }
    mocks.serverBuild = { state: 'unavailable' }
    const { rerender } = render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()

    mocks.serverBuild = { state: 'ready', buildId: SERVER_BUILD }
    mocks.localRuntime.enabled = true
    rerender(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.queryByText('服务器更新')).not.toBeInTheDocument()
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
