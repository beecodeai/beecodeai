import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigationType } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  buildId: '20260816051456-6a335a4155d9' as string | undefined,
  serverBuild: {
    state: 'ready' as 'loading' | 'unavailable' | 'ready',
    buildId: '20260816051456-server',
  },
  refreshServerInfo: vi.fn(),
  copy: vi.fn(),
}))

vi.mock('@/lib/build-id', () => ({
  get buildId() {
    return mocks.buildId
  },
}))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    serverBuild: mocks.serverBuild,
    refreshServerInfo: mocks.refreshServerInfo,
  }),
}))
vi.mock('@/services/agent-client', () => ({
  getServerUrl: () => 'http://browser.test:9630',
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mocks.copy, copied: false }),
}))

import { AboutPage } from '@/pages/about'

function LocationProbe() {
  const location = useLocation()
  const navigationType = useNavigationType()
  return <p>{`${location.pathname}${location.search}:${navigationType}`}</p>
}

describe('About page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.buildId = '20260816051456-6a335a4155d9'
    mocks.serverBuild = { state: 'ready', buildId: '20260816051456-server' }
  })

  it('shows local and Server build identities in one two-row list', () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByText('Web/APP')).toBeInTheDocument()
    expect(screen.getByText('Server')).toBeInTheDocument()
    expect(screen.getByText('20260816051456-6a335a4155d9')).toBeInTheDocument()
    expect(screen.getByText('20260816051456-server')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '关于' })).toBeInTheDocument()
    // 第一份列表是版本行；下载区是另一份列表
    expect(screen.getAllByRole('list')[0]?.children).toHaveLength(2)
    expect(mocks.refreshServerInfo).toHaveBeenCalledOnce()
  })

  it('links to the diagnostics log page', () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByRole('link', { name: /诊断日志/ })).toHaveAttribute('href', '/diagnostics')
  })

  it.each([
    [{ state: 'loading' }, '正在读取…'],
    [{ state: 'unavailable' }, '不可用'],
    [{ state: 'ready' }, '开发构建'],
  ] as const)('renders the Server %s state', (serverBuild, text) => {
    mocks.serverBuild = serverBuild
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText(text)).toBeInTheDocument()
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

  it('offers the Android and Windows downloads with an explicit debug signature note', () => {
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )

    expect(screen.getByRole('link', { name: '安卓 App' })).toHaveAttribute(
      'href',
      'http://browser.test:9630/dl/20260816051456-server/BeeCodeAI-prod-20260816051456-server.apk',
    )
    expect(screen.getByText('当前为 debug 签名')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Windows 安装程序' })).toHaveAttribute(
      'href',
      'http://browser.test:9630/dl/20260816051456-server/BeeCodeAI-Setup.exe',
    )

    fireEvent.click(screen.getByRole('button', { name: '复制安卓 App下载链接' }))
    expect(mocks.copy).toHaveBeenCalledWith(
      'http://browser.test:9630/dl/20260816051456-server/BeeCodeAI-prod-20260816051456-server.apk',
    )
  })

  it('shows an explicit empty state when the Server build is unknown', () => {
    mocks.serverBuild = { state: 'unavailable' }
    render(
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>,
    )
    expect(screen.getByText('暂无可下载的安装包')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '安卓 App' })).not.toBeInTheDocument()
  })

  it('replaces the version route with its explicit parent from the header', () => {
    render(
      <MemoryRouter initialEntries={['/home?tab=profile', '/version']} initialIndex={1}>
        <AboutPage />
        <LocationProbe />
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))

    expect(screen.getByText('/home?tab=profile:REPLACE')).toBeInTheDocument()
  })
})
