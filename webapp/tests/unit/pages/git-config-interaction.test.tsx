import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerConfigEntry } from '@/lib/schemas/search-api'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const config = vi.fn()
const updateConfig = vi.fn()
const testConnection = vi.fn()
const orgStatus = vi.fn()
const ensureOrg = vi.fn()
const health = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    gitea: { config, updateConfig, testConnection, orgStatus, ensureOrg },
    server: { health },
  }),
}))

import { GitConfigPage } from '@/pages/git-config'
import { useGitConfigStore } from '@/services/git-config-store'
import { useServerFeaturesStore } from '@/services/server-features-store'

const SUPER: HumanUser = {
  id: 1,
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const GITEA_URL_KEY = 'BEECODEAI_SERVER_GITEA_URL'

function entry(value: string): ServerConfigEntry {
  return {
    key: GITEA_URL_KEY,
    label: 'Gitea 地址',
    kind: 'plain',
    source: 'database',
    value,
    inheritedValue: '',
  }
}

beforeEach(() => {
  config.mockReset()
  updateConfig.mockReset()
  testConnection.mockReset()
  orgStatus.mockReset().mockResolvedValue({
    orgName: 'beecodeai',
    state: 'ready',
    reason: null,
    code: null,
    detail: null,
    missing: [],
  })
  ensureOrg.mockReset()
  health.mockReset().mockResolvedValue({ giteaEnabled: true })
  runtime.user = SUPER
  useGitConfigStore.getState().reset()
  useServerFeaturesStore.setState({ giteaEnabled: false })
})

afterEach(() => {
  useGitConfigStore.getState().reset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <GitConfigPage />
    </MemoryRouter>,
  )
}

describe('Git config page states', () => {
  it('renders the first frame as loading, not as a read failure (no effects run)', () => {
    useGitConfigStore.getState().reset()

    const html = renderToString(
      <MemoryRouter>
        <GitConfigPage />
      </MemoryRouter>,
    )

    // SSR 不跑 useEffect，页面必须用 store 初始态就把首帧判成「加载中」。
    expect(html).toContain('正在读取配置…')
    expect(html).not.toContain('配置读取失败')
  })

  it('shows a read failure and disables the connection test when config() rejects', async () => {
    config.mockRejectedValue({ code: 'InternalError', message: '读取配置失败' })

    renderPage()

    expect(await screen.findByText('配置读取失败')).toBeInTheDocument()
    expect(screen.getByText('配置读取失败，请先在上方重新读取')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '连接测试' })).toBeDisabled()
    expect(screen.queryByText('正在读取配置…')).not.toBeInTheDocument()
  })

  it('shows the effective issuer verbatim and warns only when it is loopback', async () => {
    config.mockResolvedValue({
      items: [entry('http://gitea.test:13300')],
      issuer: 'https://center.example.test',
    })
    const first = renderPage()
    expect(await screen.findByText('https://center.example.test')).toBeInTheDocument()
    expect(screen.queryByText(/手机 App 可能无法打开/)).not.toBeInTheDocument()
    first.unmount()

    for (const loopback of ['http://127.0.0.1:9630', 'http://[::1]:9630']) {
      config.mockResolvedValue({ items: [entry('http://gitea.test:13300')], issuer: loopback })
      const view = renderPage()
      expect(await screen.findByText(loopback)).toBeInTheDocument()
      expect(screen.getByText(/回环地址/)).toHaveTextContent('::1')
      view.unmount()
    }
  })

  it('does not label a key without a value as 来自默认值', async () => {
    config.mockResolvedValue({
      issuer: 'https://center.example.test',
      items: [
        {
          key: 'BEECODEAI_SERVER_OIDC_CLIENT_SECRET',
          label: 'OIDC 客户端密钥',
          kind: 'secret',
          source: 'default',
          value: '',
          inheritedValue: '',
        },
        {
          key: 'BEECODEAI_SERVER_OIDC_CLIENT_ID',
          label: 'OIDC 客户端 ID',
          kind: 'plain',
          source: 'default',
          value: 'beecodeai',
          inheritedValue: 'beecodeai',
        },
      ],
    })
    renderPage()

    const emptyRow = (await screen.findByText('OIDC 客户端密钥')).closest('div')
    expect(emptyRow).not.toBeNull()
    expect(within(emptyRow as HTMLElement).queryByText('来自默认值')).not.toBeInTheDocument()

    const defaultRow = screen.getByText('OIDC 客户端 ID').closest('div')
    expect(defaultRow).not.toBeNull()
    expect(within(defaultRow as HTMLElement).getByText('来自默认值')).toBeInTheDocument()
  })

  it('disables the test while dirty and re-enables it after save re-reads config', async () => {
    let items = [entry('http://gitea.test:13300')]
    config.mockImplementation(async () => ({ items }))
    updateConfig.mockImplementation(async (entries: Array<{ key: string; value?: string }>) => {
      for (const item of entries) {
        if (item.key === GITEA_URL_KEY && item.value !== undefined) items = [entry(item.value)]
      }
      return {
        items: entries.map((item) =>
          item.value === undefined
            ? { key: item.key, cleared: true }
            : { key: item.key, updatedAt: Date.now() },
        ),
      }
    })

    renderPage()
    const testButton = await screen.findByRole('button', { name: '连接测试' })
    await waitFor(() => expect(testButton).toBeEnabled())

    fireEvent.change(screen.getByLabelText('Gitea 地址'), {
      target: { value: 'http://gitea.test:13301' },
    })

    await waitFor(() => expect(testButton).toBeDisabled())
    expect(screen.getByText('有未保存的修改，请先保存再测试')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(testButton).toBeEnabled())
    expect(screen.queryByText('有未保存的修改，请先保存再测试')).not.toBeInTheDocument()
    expect(health).toHaveBeenCalledOnce()
    await waitFor(() => expect(useServerFeaturesStore.getState().giteaEnabled).toBe(true))
  })
})
