import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GiteaOrgReason, GiteaOrgState, GiteaOrgStatus } from '@/lib/schemas/gitea-api'
import type { ServerConfigEntry } from '@/lib/schemas/search-api'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const config = vi.fn()
const updateConfig = vi.fn()
const testConnection = vi.fn()
const orgStatus = vi.fn()
const ensureOrg = vi.fn()
const syncStatus = vi.fn()
const syncAll = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    gitea: { config, updateConfig, testConnection, orgStatus, ensureOrg, syncStatus, syncAll },
  }),
}))

import { GitConfigPage } from '@/pages/git-config'
import { orgReasonText, orgStateLabel } from '@/pages/git-config-org-card'
import { useGitConfigStore } from '@/services/git-config-store'

const SUPER: HumanUser = {
  id: 1,
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}

const ISSUER = 'https://center.example.test'

function org(overrides: Partial<GiteaOrgStatus> = {}): GiteaOrgStatus {
  return {
    orgName: 'beecodeai',
    state: 'ready',
    reason: null,
    code: null,
    detail: null,
    missing: [],
    ...overrides,
  }
}

function urlEntry(): ServerConfigEntry {
  return {
    key: 'BEECODEAI_SERVER_GITEA_URL',
    label: 'Gitea 地址',
    kind: 'plain',
    source: 'database',
    value: 'http://gitea.test:13300',
    inheritedValue: '',
  }
}

beforeEach(() => {
  config.mockReset().mockResolvedValue({ items: [], issuer: ISSUER })
  updateConfig.mockReset()
  testConnection.mockReset()
  orgStatus.mockReset().mockResolvedValue(org())
  ensureOrg.mockReset()
  syncStatus.mockReset().mockResolvedValue({
    configured: true,
    pendingCount: 0,
    retryingCount: 0,
    recentErrors: [],
  })
  syncAll.mockReset()
  runtime.user = SUPER
  useGitConfigStore.getState().reset()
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

/** 连接测试卡也会显示「未配置」，组织状态必须限定在「状态」行里断言。 */
async function waitForStatusLabel(text: string): Promise<void> {
  const row = screen.getByText('状态').closest('div')
  if (!row) throw new Error('status row not found')
  await waitFor(() => expect(within(row).getByText(text)).toBeInTheDocument())
}

describe('org card states', () => {
  it('shows 未配置 with only the missing Gitea fields and no action button', async () => {
    orgStatus.mockResolvedValue(
      org({
        state: 'not-configured',
        reason: 'missing-config',
        code: 'gitea_not_configured',
        detail: '缺少「Gitea 地址」「服务令牌」',
        missing: ['Gitea 地址', '服务令牌'],
      }),
    )
    renderPage()

    await waitForStatusLabel('未配置')
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(
      screen.getByText(/「Gitea 地址」「服务令牌」.*在上方 Git 配置中填写保存/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/归属组织在部署配置中设置/)).not.toBeInTheDocument()
    expect(screen.queryByText('来自部署配置')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '初始化' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新检查' })).not.toBeInTheDocument()
  })

  it('keeps the org name when only the token is missing', async () => {
    orgStatus.mockResolvedValue(
      org({
        state: 'not-configured',
        reason: 'missing-config',
        code: 'gitea_not_configured',
        missing: ['服务令牌'],
        detail: '缺少「服务令牌」',
      }),
    )
    renderPage()

    await waitForStatusLabel('未配置')
    expect(screen.getByText('beecodeai')).toBeInTheDocument()
    expect(screen.queryByText('来自部署配置')).not.toBeInTheDocument()
    expect(screen.getByText(/「服务令牌」.*在上方 Git 配置中填写保存/)).toBeInTheDocument()
  })

  it('shows 配置有误 for an invalid URL without any action button', async () => {
    orgStatus.mockResolvedValue(
      org({
        state: 'config-invalid',
        reason: 'invalid-url',
        code: 'gitea_config_incomplete',
        detail: 'Gitea 地址不能包含子路径，只填到域名和端口',
      }),
    )
    renderPage()

    await waitForStatusLabel('配置有误')
    expect(screen.getByText(/Gitea 地址格式不正确/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '初始化' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重新检查' })).not.toBeInTheDocument()
  })

  it('shows 组织不存在 and creates it with the initialize button', async () => {
    orgStatus.mockResolvedValue(
      org({ state: 'org-missing', reason: null, code: null, detail: null }),
    )
    ensureOrg.mockResolvedValue({ ...org(), created: true })
    renderPage()

    const button = await screen.findByRole('button', { name: '初始化' })
    fireEvent.click(button)

    await waitFor(() => expect(ensureOrg).toHaveBeenCalledTimes(1))
    await waitForStatusLabel('正常 · 管理员令牌')
    expect(screen.getByRole('button', { name: '重新检查' })).toBeInTheDocument()
  })

  it('shows 正常 · 管理员令牌 and does not initialize an existing org', async () => {
    renderPage()

    await waitForStatusLabel('正常 · 管理员令牌')
    expect(screen.getByText(/创建时会校验令牌的组织写权限/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重新检查' })).toBeEnabled()
    expect(ensureOrg).not.toHaveBeenCalled()
  })

  it('shows 令牌无效或权限不足 with an actionable next step for a scope problem', async () => {
    orgStatus.mockResolvedValue(
      org({
        state: 'no-permission',
        reason: 'org-scope',
        code: 'gitea_org_no_permission',
        detail: 'GET /api/v1/orgs/beecodeai 返回 HTTP 403（required read:organization）',
      }),
    )
    renderPage()

    await waitForStatusLabel('令牌无效或权限不足')
    const hint = screen.getByText(/组织读写权限/)
    expect(hint.textContent).toContain('all scope')
    expect(hint.textContent).not.toMatch(/HTTP|required/)
    expect(screen.getByText('查看详情').closest('details')).not.toHaveAttribute('open')
  })

  it('keeps HTTP status out of the main copy and shows it in 查看详情', async () => {
    orgStatus.mockResolvedValue(
      org({
        state: 'unreachable',
        reason: 'http-error',
        code: 'gitea_unreachable',
        detail: 'GET /api/v1/user 返回 HTTP 404',
      }),
    )
    renderPage()

    await waitForStatusLabel('无法连接')
    const hint = screen.getByText(/Gitea 返回异常响应/)
    expect(hint.textContent).not.toMatch(/HTTP/)
    const details = screen.getByText('查看详情').closest('details')
    if (!details) throw new Error('details not found')
    expect(details).not.toHaveAttribute('open')
    fireEvent.click(screen.getByText('查看详情'))
    expect(details).toHaveAttribute('open')
    expect(within(details).getByText(/HTTP 404/)).toBeInTheDocument()
  })

  it('shows the initialization failure and clears it on retry', async () => {
    orgStatus.mockResolvedValue(
      org({ state: 'org-missing', reason: null, code: null, detail: null }),
    )
    const failure = '归属组织名不可用，可能已被个人用户或其它组织占用。'
    ensureOrg.mockRejectedValueOnce(new Error(failure))
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '初始化' }))
    expect(await screen.findByText(failure)).toBeInTheDocument()

    ensureOrg.mockResolvedValueOnce({ ...org(), created: true })
    fireEvent.click(screen.getByRole('button', { name: '初始化' }))
    await waitFor(() => expect(screen.queryByText(failure)).not.toBeInTheDocument())
    await waitForStatusLabel('正常 · 管理员令牌')
  })

  it('shows 检查失败 with a fixed hint when the first check fails and retries', async () => {
    orgStatus.mockRejectedValueOnce(new Error('fetch failed'))
    renderPage()

    await waitForStatusLabel('检查失败')
    const hint = screen.getByText('读取组织状态失败，请检查网络后重试。')
    expect(hint.textContent).not.toContain('fetch failed')
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitForStatusLabel('正常 · 管理员令牌')
  })

  it('turns 初始化 into 重试 when a later check fails, then recovers', async () => {
    orgStatus.mockResolvedValue(
      org({ state: 'org-missing', reason: null, code: null, detail: null }),
    )
    renderPage()

    await waitForStatusLabel('组织不存在')
    expect(screen.getByRole('button', { name: '初始化' })).toBeInTheDocument()

    orgStatus.mockRejectedValueOnce(new Error('fetch failed'))
    await act(() => useGitConfigStore.getState().loadOrgStatus())

    await waitForStatusLabel('检查失败')
    expect(screen.getByText('读取组织状态失败，请检查网络后重试。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '初始化' })).not.toBeInTheDocument()

    orgStatus.mockResolvedValueOnce(org())
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitForStatusLabel('正常 · 管理员令牌')
  })

  it('disables the action and explains why when the form is dirty', async () => {
    config.mockResolvedValue({ items: [urlEntry()], issuer: ISSUER })
    renderPage()

    const button = await screen.findByRole('button', { name: '重新检查' })
    await waitFor(() => expect(button).toBeEnabled())

    fireEvent.change(screen.getByLabelText('Gitea 地址'), {
      target: { value: 'http://gitea.test:13301' },
    })

    await waitFor(() => expect(button).toBeDisabled())
    expect(screen.getByText('有未保存的修改，请先保存再检查')).toBeInTheDocument()
  })
})

describe('org card copy', () => {
  const cases: Array<{ state: GiteaOrgState; reason: GiteaOrgReason | null; missing?: string[] }> =
    [
      { state: 'not-configured', reason: 'missing-config', missing: ['Gitea 地址', '服务令牌'] },
      { state: 'config-invalid', reason: 'invalid-url' },
      { state: 'org-missing', reason: null },
      { state: 'ready', reason: null },
      { state: 'no-permission', reason: 'token-rejected' },
      { state: 'no-permission', reason: 'not-admin' },
      { state: 'no-permission', reason: 'org-scope' },
      { state: 'unreachable', reason: 'unreachable' },
      { state: 'unreachable', reason: 'not-gitea' },
      { state: 'unreachable', reason: 'http-error' },
    ]

  for (const entry of cases) {
    it(`maps ${entry.state}/${String(entry.reason)} to human copy without diagnostics`, () => {
      const text = orgReasonText(
        org({ state: entry.state, reason: entry.reason, missing: entry.missing ?? [] }),
      )
      expect(text).toBeTruthy()
      expect(text).not.toMatch(/HTTP /)
      expect(text).not.toMatch(/required/)
      expect(text).not.toMatch(
        /gitea_(not_configured|config_incomplete|unreachable|service_token_invalid|org_no_permission|org_name_taken)/,
      )
    })
  }

  it('has a label for every state', () => {
    const states: GiteaOrgState[] = [
      'not-configured',
      'config-invalid',
      'org-missing',
      'ready',
      'no-permission',
      'unreachable',
    ]
    for (const state of states) expect(orgStateLabel(state).length).toBeGreaterThan(0)
  })
})
