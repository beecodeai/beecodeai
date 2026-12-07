import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppState } from '@/hooks/use-app-state'
import { useAppState } from '@/hooks/use-app-state'
import { SdkError } from '@/lib/sdk/errors'
import { HumanAuthScreen } from '@/pages/human-auth'
import { useServerFeaturesStore } from '@/services/server-features-store'

const mocks = vi.hoisted(() => ({
  getServerUrl: vi.fn(),
  getClient: vi.fn(),
  initClient: vi.fn(),
  ensureConnected: vi.fn(),
  disconnect: vi.fn(),
  disconnectRealtime: vi.fn(),
  onHumanSessionInvalid: vi.fn(),
  health: vi.fn(),
  authMe: vi.fn(),
  authLogin: vi.fn(),
  authLogout: vi.fn(),
  getSession: vi.fn(),
  setSession: vi.fn(),
  removeSession: vi.fn(),
  setServerUrl: vi.fn(),
  clearServerUrl: vi.fn(),
  createClient: vi.fn(),
  closeClient: vi.fn(),
  clearAppData: vi.fn(),
  startCloudConfig: vi.fn(),
  isTauri: vi.fn(),
  controlStatus: vi.fn(),
  uninstallDaemon: vi.fn(),
  localServerStatus: vi.fn(),
  localServerStop: vi.fn(),
  humanSessionInvalidListener: null as
    | null
    | ((context: { error: { code: string }; client: unknown; credential: string }) => void),
  fetchComputers: vi.fn(),
  fetchAgents: vi.fn(),
  fetchRepos: vi.fn(),
  fetchTeams: vi.fn(),
  fetchProviders: vi.fn(),
  refreshTaskLists: vi.fn(),
  fetchLatestSessionSummaries: vi.fn(),
  loadTask: vi.fn(),
  openTaskIds: [] as number[],
}))

vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))
vi.mock('@/services/control-plane', () => ({
  controlPlane: {
    status: mocks.controlStatus,
    uninstallDaemon: mocks.uninstallDaemon,
    localServerStatus: mocks.localServerStatus,
    localServerStop: mocks.localServerStop,
  },
}))
vi.mock('@/services/server-url', () => ({
  getServerUrl: mocks.getServerUrl,
  setServerUrl: mocks.setServerUrl,
  clearServerUrl: mocks.clearServerUrl,
  normalizeServerUrl: (value: string) => value.trim().replace(/\/$/, ''),
}))
vi.mock('@/lib/sdk/client', () => ({ createClient: mocks.createClient }))
vi.mock('@/services/agent-client', () => ({
  getClient: mocks.getClient,
  initClient: mocks.initClient,
  ensureConnected: mocks.ensureConnected,
  disconnect: mocks.disconnect,
  disconnectRealtime: mocks.disconnectRealtime,
  onHumanSessionInvalid: mocks.onHumanSessionInvalid,
}))
vi.mock('@/services/cloud-config', () => ({
  startCloudConfig: mocks.startCloudConfig,
}))
vi.mock('@/services/app-data', () => ({
  refreshAppData: vi.fn(async () => {
    await Promise.all([
      mocks.fetchComputers(),
      mocks.fetchAgents(),
      mocks.fetchRepos(),
      mocks.fetchTeams(),
      mocks.fetchProviders(),
    ])
    await mocks.refreshTaskLists()
    await mocks.fetchLatestSessionSummaries(mocks.openTaskIds, { throwOnError: true })
  }),
  clearAppData: mocks.clearAppData,
}))
vi.mock('@/services/human-session', () => ({
  humanSessionStore: {
    get: mocks.getSession,
    set: mocks.setSession,
    remove: mocks.removeSession,
  },
}))
vi.mock('@/services/computer-store', () => ({
  useComputerStore: { getState: () => ({ fetchComputers: mocks.fetchComputers }) },
}))
vi.mock('@/services/agent-store', () => ({
  useAgentStore: { getState: () => ({ fetchAgents: mocks.fetchAgents }) },
}))
vi.mock('@/services/repo-store', () => ({
  useRepoStore: { getState: () => ({ fetchRepos: mocks.fetchRepos }) },
}))
vi.mock('@/services/team-store', () => ({
  useTeamStore: {
    getState: () => ({
      fetchTeams: mocks.fetchTeams,
      teams: [],
      activeTeamId: -1,
    }),
  },
}))
vi.mock('@/services/provider-store', () => ({
  useProviderStore: { getState: () => ({ fetchProviders: mocks.fetchProviders }) },
}))
vi.mock('@/services/task-store', () => ({
  useTaskStore: {
    getState: () => ({
      openTaskIds: mocks.openTaskIds,
      eventLogs: {},
      refreshTaskLists: mocks.refreshTaskLists,
      loadTask: mocks.loadTask,
    }),
  },
}))
vi.mock('@/services/session-store', () => ({
  useSessionStore: {
    getState: () => ({ fetchLatestSessionSummaries: mocks.fetchLatestSessionSummaries }),
  },
}))

describe('useAppState Server bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useServerFeaturesStore.setState({ giteaEnabled: false })
    mocks.openTaskIds = [101]
    mocks.getServerUrl.mockReturnValue('http://server.test')
    mocks.localServerStatus.mockResolvedValue({ installed: false, publicUrl: null })
    mocks.localServerStop.mockResolvedValue(undefined)
    mocks.setServerUrl.mockImplementation((url: string) => {
      mocks.getServerUrl.mockReturnValue(url)
      return url
    })
    mocks.clearServerUrl.mockImplementation(() => {
      mocks.getServerUrl.mockReturnValue(null)
    })
    mocks.closeClient.mockResolvedValue(undefined)
    mocks.createClient.mockReturnValue({
      server: { health: mocks.health },
      auth: { login: mocks.authLogin },
      close: mocks.closeClient,
    })
    mocks.getClient.mockReturnValue({
      server: { health: mocks.health },
      auth: { me: mocks.authMe, login: mocks.authLogin, logout: mocks.authLogout },
    })
    mocks.health.mockResolvedValue({ ok: true, initialized: true, buildId: 'server-build-1' })
    mocks.getSession.mockResolvedValue('human-token')
    mocks.setSession.mockResolvedValue(undefined)
    mocks.removeSession.mockResolvedValue(undefined)
    mocks.authMe.mockResolvedValue({
      user: {
        id: 1,
        account: 'human@example.test',
        displayName: 'Human',
        status: 'active',
        isSuperAdmin: false,
        createdAt: 1,
        updatedAt: 1,
      },
      authSession: { id: 1, createdAt: 1 },
    })
    mocks.authLogin.mockResolvedValue({
      token: 'new-token',
      user: {
        id: 2,
        account: 'next@example.test',
        displayName: 'Next',
        status: 'active',
        createdAt: 2,
        updatedAt: 2,
      },
      authSession: { id: 2, createdAt: 2 },
    })
    mocks.isTauri.mockReturnValue(false)
    mocks.controlStatus.mockResolvedValue({ configured: true })
    mocks.uninstallDaemon.mockResolvedValue(undefined)
    mocks.ensureConnected.mockResolvedValue(undefined)
    mocks.disconnect.mockResolvedValue(undefined)
    mocks.disconnectRealtime.mockResolvedValue(undefined)
    mocks.authLogout.mockResolvedValue({ success: true })
    mocks.humanSessionInvalidListener = null
    mocks.onHumanSessionInvalid.mockImplementation((listener) => {
      mocks.humanSessionInvalidListener = listener
      return () => {
        if (mocks.humanSessionInvalidListener === listener) mocks.humanSessionInvalidListener = null
      }
    })
    for (const mock of [
      mocks.fetchComputers,
      mocks.fetchAgents,
      mocks.fetchRepos,
      mocks.fetchTeams,
      mocks.fetchProviders,
      mocks.refreshTaskLists,
      mocks.fetchLatestSessionSummaries,
      mocks.loadTask,
    ]) {
      mock.mockResolvedValue(undefined)
    }
  })

  it('connects with the address only and lands on the login screen', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    // 新服务器还没有登录态。
    mocks.getSession.mockResolvedValue(null)

    await act(async () => {
      await result.current.connectServer('https://next.example.test')
    })

    // 连接页只负责连服务器：不在这里登录。
    expect(mocks.authLogin).not.toHaveBeenCalled()
    expect(mocks.setServerUrl).toHaveBeenCalledWith('https://next.example.test')
    await waitFor(() => expect(result.current.status).toBe('login'))
  })

  it('does not stop the local Server when connecting to it by loopback address', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue('http://127.0.0.1:9630')
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://127.0.0.1:9630',
    })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.connectServer('http://127.0.0.1:9630')
    })

    expect(mocks.localServerStop).not.toHaveBeenCalled()
    expect(mocks.uninstallDaemon).not.toHaveBeenCalled()
    expect(mocks.setServerUrl).toHaveBeenCalledWith('http://127.0.0.1:9630')
  })

  it('does not stop the local Server when connecting to its LAN address', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue('http://192.168.1.20:9630')
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://192.168.1.20:9630',
    })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.connectServer('http://192.168.1.20:9630')
    })

    expect(mocks.localServerStop).not.toHaveBeenCalled()
    expect(mocks.uninstallDaemon).not.toHaveBeenCalled()
    expect(mocks.setServerUrl).toHaveBeenCalledWith('http://192.168.1.20:9630')
  })

  it('routes an uninitialized Server to claim without requiring an account', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.health.mockResolvedValue({ ok: true, initialized: false })

    await act(async () => {
      await result.current.connectServer('https://next.example.test', '', '')
    })

    expect(mocks.authLogin).not.toHaveBeenCalled()
    expect(mocks.setServerUrl).toHaveBeenCalledWith('https://next.example.test')
    await waitFor(() => expect(result.current.status).toBe('bootstrap'))
  })

  it('does not ask for credentials before the Server is known', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.health.mockResolvedValue({ ok: true, initialized: true })
    mocks.getSession.mockResolvedValue(null)

    await act(async () => {
      await result.current.connectServer('https://next.example.test')
    })

    expect(mocks.authLogin).not.toHaveBeenCalled()
    await waitFor(() => expect(result.current.status).toBe('login'))
  })

  it('prefers the daemon serverUrl over the local LAN address on startup', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue(null)
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://192.168.1.20:9630',
    })
    mocks.controlStatus.mockResolvedValue({
      configured: true,
      server_url: 'http://127.0.0.1:9630',
    })
    renderHook(() => useAppState())
    await waitFor(() => expect(mocks.setServerUrl).toHaveBeenCalledWith('http://127.0.0.1:9630'))
    expect(mocks.localServerStop).not.toHaveBeenCalled()
  })

  it('never uninstalls the daemon config because its serverUrl differs from the business URL', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue('https://remote.example.com')
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://192.168.1.20:9630',
    })
    mocks.controlStatus.mockResolvedValue({
      configured: true,
      server_url: 'http://127.0.0.1:9630',
    })
    renderHook(() => useAppState())
    await waitFor(() => expect(mocks.controlStatus).toHaveBeenCalled())
    expect(mocks.uninstallDaemon).not.toHaveBeenCalled()
  })

  it('uninstalls the daemon before clearing the current Server on desktop', async () => {
    mocks.isTauri.mockReturnValue(true)
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.changeServer()
    })

    expect(mocks.uninstallDaemon).toHaveBeenCalledOnce()
    expect(mocks.clearServerUrl).toHaveBeenCalledOnce()
    expect(result.current.status).toBe('setup')
  })

  it('stops the local Server before uninstalling when the current Server is local', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue('http://localhost:9630')
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://127.0.0.1:9630',
    })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.changeServer()
    })

    expect(mocks.localServerStop).toHaveBeenCalledOnce()
    expect(mocks.uninstallDaemon).toHaveBeenCalledOnce()
    expect(mocks.localServerStop.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.uninstallDaemon.mock.invocationCallOrder[0],
    )
  })

  it('stops the local Server when switching between remote Servers too', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.getServerUrl.mockReturnValue('https://remote.example.com')
    mocks.localServerStatus.mockResolvedValue({
      installed: true,
      running: true,
      publicUrl: 'http://localhost:9630',
    })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.changeServer()
    })

    expect(mocks.localServerStop).toHaveBeenCalled()
    expect(mocks.uninstallDaemon).toHaveBeenCalledOnce()
  })

  it('does not uninstall when the daemon is not configured', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.controlStatus.mockResolvedValue({ configured: false })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.changeServer()
    })

    expect(mocks.uninstallDaemon).not.toHaveBeenCalled()
    expect(mocks.clearServerUrl).toHaveBeenCalledOnce()
  })

  it('keeps the current Server when daemon uninstall fails', async () => {
    mocks.isTauri.mockReturnValue(true)
    mocks.uninstallDaemon.mockRejectedValue(new Error('uninstall failed'))
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await expect(
      act(async () => {
        await result.current.changeServer()
      }),
    ).rejects.toThrow('卸载接入器失败')

    expect(mocks.clearServerUrl).not.toHaveBeenCalled()
  })

  it('clears the current Server and returns to setup on change', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await result.current.changeServer()
    })

    expect(mocks.clearServerUrl).toHaveBeenCalledOnce()
    expect(result.current.status).toBe('setup')
  })

  it('loads bounded Task and Session summaries before becoming ready', async () => {
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))

    // 启动探测 1 次 + 健康轮询首次 1 次；轮询是 15 秒一次的单飞，不会在启动阶段堆请求。
    expect(mocks.health.mock.calls.length).toBeLessThanOrEqual(2)
    expect(mocks.fetchComputers).toHaveBeenCalledOnce()
    expect(mocks.fetchAgents).toHaveBeenCalledOnce()
    expect(mocks.fetchRepos).toHaveBeenCalledOnce()
    expect(mocks.fetchTeams).toHaveBeenCalledOnce()
    expect(mocks.fetchProviders).toHaveBeenCalledOnce()
    expect(mocks.refreshTaskLists).toHaveBeenCalledOnce()
    expect(mocks.fetchLatestSessionSummaries).toHaveBeenCalledWith([101], { throwOnError: true })
    expect(mocks.loadTask).not.toHaveBeenCalled()
    expect(mocks.ensureConnected).toHaveBeenCalledOnce()
    expect(result.current.serverBuild).toEqual({
      state: 'ready',
      buildId: 'server-build-1',
      deployment: null,
    })
  })

  it('carries the Server deployment into the global app state', async () => {
    mocks.health.mockResolvedValue({
      ok: true,
      initialized: true,
      buildId: 'server-build-1',
      deployment: 'prod',
    })
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.serverBuild).toEqual({
      state: 'ready',
      buildId: 'server-build-1',
      deployment: 'prod',
    })
  })

  it('stores giteaEnabled from Server health', async () => {
    mocks.health.mockResolvedValue({
      ok: true,
      initialized: true,
      buildId: 'server-build-1',
      giteaEnabled: false,
    })
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(useServerFeaturesStore.getState().giteaEnabled).toBe(false)
  })

  it('keeps login reachable when machine initialization failed but an admin already exists', async () => {
    mocks.health.mockResolvedValue({
      service: 'beecodeai-server',
      state: 'initialization_failed',
      error: 'bootstrap_failed',
      ready: false,
      initialized: true,
      buildId: 'server-build-1',
    })
    mocks.getSession.mockResolvedValue(null)

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('login'))
    expect(result.current.authMessage).toBe('服务初始化失败，可先登录')
    expect(result.current.error).toBeNull()
  })

  it('still blocks the product when initialization failed and there is no admin yet', async () => {
    mocks.health.mockResolvedValue({
      service: 'beecodeai-server',
      state: 'initialization_failed',
      error: 'bootstrap_failed',
      ready: false,
      initialized: false,
      buildId: 'server-build-1',
    })

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('服务初始化失败')
  })

  it('does not leave initialization loading or clear the saved session on a non-session 401', async () => {
    mocks.authMe.mockRejectedValueOnce(
      new SdkError('Computer token is invalid', 401, 'ComputerTokenInvalid'),
    )

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('Computer token is invalid（错误码：ComputerTokenInvalid）')
    expect(mocks.removeSession).not.toHaveBeenCalled()
    expect(mocks.clearAppData).not.toHaveBeenCalled()
  })

  it('becomes ready without loading open Task event history', async () => {
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
  })

  it('keeps the HTTP product usable when the optional realtime connection is initially unavailable', async () => {
    mocks.ensureConnected.mockRejectedValue(new Error('websocket unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.error).toBeNull()
  })

  it('leaves product and clears local state when an authenticated RPC returns AccountDisabled', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const client = mocks.getClient()

    await act(async () => {
      mocks.humanSessionInvalidListener?.({
        error: { code: 'AccountDisabled' },
        client,
        credential: 'human-token',
      })
    })

    await waitFor(() => expect(result.current.status).toBe('login'))
    expect(mocks.disconnectRealtime).toHaveBeenCalledOnce()
    expect(mocks.removeSession).toHaveBeenCalledWith('http://server.test')
    expect(mocks.clearAppData).toHaveBeenCalledOnce()
    expect(result.current.authMessage).toBe('账号已停用，请联系其他用户恢复')
  })

  it('clears local state when an authenticated RPC returns HumanSessionInvalid', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const client = mocks.getClient()

    await act(async () => {
      mocks.humanSessionInvalidListener?.({
        error: { code: 'HumanSessionInvalid' },
        client,
        credential: 'human-token',
      })
    })

    await waitFor(() => expect(result.current.status).toBe('login'))
    expect(mocks.disconnectRealtime).toHaveBeenCalledOnce()
    expect(mocks.removeSession).toHaveBeenCalledWith('http://server.test')
    expect(mocks.clearAppData).toHaveBeenCalledOnce()
    expect(result.current.authMessage).toBe('登录已失效，请重新登录')
  })

  it('ignores a late Human Session invalidation from an older Server client', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      mocks.humanSessionInvalidListener?.({
        error: { code: 'HumanSessionInvalid' },
        client: { server: 'old' },
        credential: 'human-token',
      })
    })

    expect(result.current.status).toBe('ready')
    expect(mocks.clearAppData).not.toHaveBeenCalled()
    expect(mocks.removeSession).not.toHaveBeenCalled()
  })

  it('ignores a late Human Session invalidation from the previous Session on the same Server', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    const client = mocks.getClient()

    await act(async () => {
      await result.current.establishSession({
        token: 'new-token',
        user: {
          id: 2,
          account: 'next@example.test',
          displayName: 'Next',
          status: 'active',
          isSuperAdmin: false,
          createdAt: 2,
          updatedAt: 2,
        },
        authSession: { id: 2, createdAt: 2 },
      })
      mocks.humanSessionInvalidListener?.({
        error: { code: 'HumanSessionInvalid' },
        client,
        credential: 'human-token',
      })
    })

    expect(result.current.status).toBe('ready')
    expect(result.current.user?.id).toBe(2)
    expect(mocks.removeSession).not.toHaveBeenCalled()
  })

  it('submits public login and enters product while old remote logout remains pending', async () => {
    let finishRemoteLogout: () => void = () => undefined
    mocks.authLogout.mockReturnValueOnce(
      new Promise<{ success: true }>((resolve) => {
        finishRemoteLogout = () => resolve({ success: true })
      }),
    )
    let currentRuntime: AppState | null = null
    function Harness() {
      const runtime = useAppState()
      currentRuntime = runtime
      return runtime.status === 'login' ? (
        <HumanAuthScreen runtime={runtime} />
      ) : (
        <div>{runtime.status}</div>
      )
    }
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    )
    await screen.findByText('ready')

    await act(async () => currentRuntime?.logout())
    await screen.findByRole('heading', { name: '登录艺爪编程' })
    fireEvent.change(screen.getByPlaceholderText('填写用户名或邮箱'), {
      target: { value: 'next@example.test' },
    })
    fireEvent.change(screen.getByPlaceholderText('填写登录密码'), {
      target: { value: 'password1' },
    })
    fireEvent.click(screen.getByRole('button', { name: '登录' }))

    await screen.findByText('ready')
    expect(mocks.authLogin).toHaveBeenCalledWith({
      account: 'next@example.test',
      password: 'password1',
    })
    expect(mocks.setSession).toHaveBeenCalledWith('http://server.test', 'new-token')
    expect(mocks.disconnect).not.toHaveBeenCalled()

    finishRemoteLogout()
  })

  it('makes local logout immediate even when native token cleanup and disconnect fail', async () => {
    mocks.disconnectRealtime.mockRejectedValue(new Error('native close failed'))
    mocks.removeSession.mockRejectedValue(new Error('keychain remove failed'))
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => result.current.logout())

    expect(result.current.status).toBe('login')
    expect(mocks.clearAppData).toHaveBeenCalledOnce()
    expect(mocks.authLogout).toHaveBeenCalledWith('human-token')
  })

  it('keeps the saved session and exposes retry when product bootstrap after login fails', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.fetchProviders.mockRejectedValueOnce(new Error('snapshot unavailable'))

    await act(async () => {
      await expect(
        result.current.establishSession({
          token: 'new-token',
          user: {
            id: 2,
            account: 'next@example.test',
            displayName: 'Next',
            status: 'active',
            createdAt: 2,
            updatedAt: 2,
          },
          authSession: { id: 2, createdAt: 2 },
        }),
      ).rejects.toThrow('snapshot unavailable')
    })

    expect(result.current.status).toBe('error')
    expect(result.current.error).toBe('snapshot unavailable')
    expect(mocks.removeSession).not.toHaveBeenCalled()
  })

  it('enters a reversible Server switch without changing the origin environment', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    act(() => result.current.switchServer())

    expect(result.current.status).toBe('setup')
    expect(result.current.setupCanGoBack).toBe(true)
    expect(mocks.clearAppData).not.toHaveBeenCalled()
    expect(mocks.setServerUrl).not.toHaveBeenCalled()
    expect(mocks.disconnect).not.toHaveBeenCalled()
    expect(mocks.removeSession).not.toHaveBeenCalled()

    act(() => result.current.cancelServerSwitch())

    expect(result.current.status).toBe('ready')
    expect(result.current.setupCanGoBack).toBe(false)
  })

  it('keeps first-time Setup forward-only because there is no configured environment', async () => {
    mocks.getServerUrl.mockReturnValue(null)
    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('setup'))
    expect(result.current.setupCanGoBack).toBe(false)

    act(() => result.current.cancelServerSwitch())
    expect(result.current.status).toBe('setup')
  })

  it('returns to bootstrap after cancelling Server switching', async () => {
    mocks.health.mockResolvedValue({ ok: true, initialized: false })
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('bootstrap'))
    act(() => result.current.switchServer())
    act(() => result.current.cancelServerSwitch())

    expect(result.current.status).toBe('bootstrap')
  })

  it('returns to the same initialization error after cancelling Server switching', async () => {
    mocks.health.mockRejectedValue(new Error('origin offline'))
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('error'))

    act(() => result.current.switchServer())
    act(() => result.current.cancelServerSwitch())

    expect(result.current.status).toBe('error')
    expect(result.current.error).toBe('origin offline')
  })

  it('commits a verified Server address before rerunning the single bootstrap decision', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    vi.clearAllMocks()
    mocks.getServerUrl.mockReturnValue('http://server.test')
    mocks.setServerUrl.mockImplementation((url: string) => {
      mocks.getServerUrl.mockReturnValue(url)
      return url
    })
    mocks.health.mockResolvedValue({ ok: true, initialized: true, buildId: 'next-build' })
    mocks.getSession.mockResolvedValue(null)

    act(() => result.current.switchServer())
    act(() => result.current.handleSetupComplete('https://next.example.test'))

    expect(mocks.setServerUrl).toHaveBeenCalledWith('https://next.example.test')
    expect(mocks.initClient).toHaveBeenCalledWith('https://next.example.test')
    expect(mocks.clearAppData).toHaveBeenCalledOnce()
    expect(mocks.removeSession).not.toHaveBeenCalled()
    await waitFor(() => expect(result.current.status).toBe('login'))
    expect(result.current.setupCanGoBack).toBe(false)
  })

  it('carries the local server bootstrap code into the claim screen', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))
    mocks.health.mockResolvedValue({ ok: true, initialized: false })

    act(() => result.current.handleSetupComplete('http://127.0.0.1:9632', 'ABCD1234'))

    await waitFor(() => expect(result.current.status).toBe('bootstrap'))
    expect(result.current.bootstrapCode).toBe('ABCD1234')
  })

  it('shows an initialization error when any shared snapshot cannot be loaded', async () => {
    mocks.fetchProviders.mockRejectedValue(new Error('provider snapshot unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('provider snapshot unavailable')
  })

  it('shows an initialization error when bounded Task data cannot be loaded', async () => {
    mocks.refreshTaskLists.mockRejectedValue(new Error('task snapshot unavailable'))

    const { result } = renderHook(() => useAppState())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.error).toBe('task snapshot unavailable')
  })

  it('retries the same global bootstrap after an initialization failure', async () => {
    mocks.fetchRepos
      .mockRejectedValueOnce(new Error('repo snapshot unavailable'))
      .mockResolvedValue(undefined)
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('error'))

    act(() => result.current.retry())

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(mocks.fetchRepos).toHaveBeenCalledTimes(2)
    expect(mocks.refreshTaskLists).toHaveBeenCalledOnce()
  })

  it('reuses the startup health for client/start instead of requesting it again', async () => {
    const { result } = renderHook(() => useAppState())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    expect(mocks.startCloudConfig).toHaveBeenCalledTimes(1)
    const options = mocks.startCloudConfig.mock.calls[0]?.[0] as
      | { serverHealth?: Promise<unknown> }
      | undefined
    expect(options?.serverHealth).toBeInstanceOf(Promise)
    await expect(options?.serverHealth).resolves.toMatchObject({ initialized: true })
  })
})
