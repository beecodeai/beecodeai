import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GiteaEnsureOrgResult, GiteaOrgStatus } from '@/lib/schemas/gitea-api'
import type { ServerConfigListResponse } from '@/lib/schemas/search-api'

const config = vi.fn()
const updateConfig = vi.fn()
const testConnection = vi.fn()
const orgStatus = vi.fn()
const ensureOrg = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ gitea: { config, updateConfig, testConnection, orgStatus, ensureOrg } }),
}))

import { useGitConfigStore } from '@/services/git-config-store'

const GITEA_URL = 'BEECODEAI_SERVER_GITEA_URL'

function configResponse(url = 'http://gitea.test:13300'): ServerConfigListResponse {
  return {
    issuer: 'https://center.example.test',
    items: [
      {
        key: GITEA_URL,
        label: 'Gitea 地址',
        kind: 'plain',
        source: 'database',
        value: url,
        inheritedValue: '',
      },
    ],
  }
}

function orgStatusOf(overrides: Partial<GiteaOrgStatus> = {}): GiteaOrgStatus {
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

afterEach(() => {
  config.mockReset()
  updateConfig.mockReset()
  testConnection.mockReset()
  orgStatus.mockReset()
  ensureOrg.mockReset()
  useGitConfigStore.getState().reset()
})

describe('git config store', () => {
  it('loads config from the gitea group', async () => {
    config.mockResolvedValue(configResponse())

    await useGitConfigStore.getState().loadConfig()

    expect(config).toHaveBeenCalled()
    expect(useGitConfigStore.getState().config).toEqual(configResponse())
  })

  it('re-reads config and clears the test state after saving', async () => {
    updateConfig.mockResolvedValue({ items: [{ key: GITEA_URL, updatedAt: 1 }] })
    config.mockResolvedValue(configResponse())
    useGitConfigStore.setState({ testVersion: '1.27.3', testError: '旧错误' })

    const ok = await useGitConfigStore
      .getState()
      .saveConfig([{ key: GITEA_URL, value: 'http://gitea.test:13300' }])

    expect(ok).toBe(true)
    expect(updateConfig).toHaveBeenCalledWith([
      { key: GITEA_URL, value: 'http://gitea.test:13300' },
    ])
    const state = useGitConfigStore.getState()
    expect(state.config).toEqual(configResponse())
    expect(state.testVersion).toBeNull()
    expect(state.testError).toBeNull()
  })

  it('stores the version on a successful connection test', async () => {
    testConnection.mockResolvedValue({ version: '1.27.3' })

    await useGitConfigStore.getState().testConnection()

    const state = useGitConfigStore.getState()
    expect(state.testing).toBe(false)
    expect(state.testVersion).toBe('1.27.3')
    expect(state.testError).toBeNull()
  })

  it('ignores a stale orgStatus response that arrives after a newer one', async () => {
    let resolveFirst!: (value: GiteaOrgStatus) => void
    orgStatus.mockReturnValueOnce(
      new Promise<GiteaOrgStatus>((resolve) => {
        resolveFirst = resolve
      }),
    )
    const first = useGitConfigStore.getState().loadOrgStatus()
    orgStatus.mockResolvedValueOnce(orgStatusOf())
    await useGitConfigStore.getState().loadOrgStatus()
    resolveFirst(orgStatusOf({ state: 'org-missing' }))
    await first

    const state = useGitConfigStore.getState()
    expect(state.org?.state).toBe('ready')
    expect(state.orgLoading).toBe(false)
  })

  it('ignores a stale ensureOrg response superseded by a newer check', async () => {
    let resolveEnsure!: (value: GiteaEnsureOrgResult) => void
    ensureOrg.mockReturnValueOnce(
      new Promise<GiteaEnsureOrgResult>((resolve) => {
        resolveEnsure = resolve
      }),
    )
    const first = useGitConfigStore.getState().ensureOrg()
    orgStatus.mockResolvedValueOnce(orgStatusOf({ state: 'org-missing' }))
    await useGitConfigStore.getState().loadOrgStatus()
    resolveEnsure({ ...orgStatusOf(), created: true })

    expect(await first).toBeNull()
    const state = useGitConfigStore.getState()
    expect(state.org?.state).toBe('org-missing')
    expect(state.orgEnsuring).toBe(false)
  })

  it('clears a previous org check error when initializing', async () => {
    useGitConfigStore.setState({
      orgError: '读取组织状态失败，请检查网络后重试。',
      orgErrorDetail: 'old detail',
    })
    ensureOrg.mockResolvedValue({ ...orgStatusOf(), created: true })

    const created = await useGitConfigStore.getState().ensureOrg()

    expect(created).toBe(true)
    const state = useGitConfigStore.getState()
    expect(state.orgError).toBeNull()
    expect(state.orgErrorDetail).toBeNull()
    expect(state.org?.state).toBe('ready')
  })

  it('keeps the server error code on a failed connection test', async () => {
    testConnection.mockRejectedValue({
      code: 'gitea_unreachable',
      message: '连接 Gitea 失败，请检查地址与网络',
    })

    await useGitConfigStore.getState().testConnection()

    const state = useGitConfigStore.getState()
    expect(state.testVersion).toBeNull()
    expect(state.testError).toContain('连接 Gitea 失败')
    expect(state.testError).toContain('gitea_unreachable')
  })
})
