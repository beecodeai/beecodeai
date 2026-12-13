import { afterEach, describe, expect, it, vi } from 'vitest'
import { isSdkError } from '@/lib/sdk'
import { createClient } from '@/lib/sdk/client'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const computer = {
  id: 31,
  name: 'Workstation',
  ownerUserId: 7,
  ownerDisplayName: 'Owner',
  reachability: 'online',
  lastSeenAt: 10,
  deletedAt: null,
  createdAt: 1,
  updatedAt: 2,
  daemonInstalledBuildId: null,
  daemonSyncStatus: null,
  daemonLatestBuildId: null,
}

const statusBody = {
  ok: true,
  computerId: 31,
  online: true,
  instanceId: '11111111-1111-4111-8111-111111111111',
  buildId: '20260816051456-6a335a4155d9',
  installedBuildId: '20260816051456-6a335a4155d9',
  latestBuildId: '20260816051456-6a335a4155d9',
  versions: ['20260816051456-6a335a4155d9'],
  upToDate: true,
  platform: 'linux',
  arch: 'x64',
  syncStatus: null,
  lastError: null,
  lastSyncAt: 1_800_000_000_000,
}

describe('Computer SDK HTTP contract', () => {
  afterEach(() => vi.restoreAllMocks())

  it('uses POST server/health with an empty body and validates identity', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        service: 'beecodeai-server',
        ready: true,
        initialized: true,
        buildId: '20260816051456-6a335a4155d9',
        search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
      }),
    )
    const client = createClient({ url: 'http://server.test:9630' })

    await expect(client.server.health()).resolves.toEqual({
      service: 'beecodeai-server',
      ready: true,
      initialized: true,
      buildId: '20260816051456-6a335a4155d9',
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://server.test:9630/api/server/health',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    )
  })

  it('accepts a development Server health response without buildId', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ service: 'beecodeai-server', ready: true, initialized: true }),
    )
    const client = createClient({ url: 'http://server.test:9630' })
    // 响应里没有 giteaEnabled 就是「没读到」，解析后保持 undefined：
    // 由 applyServerHealth 决定不动 store，不在这种地方编一个默认值出来。
    await expect(client.server.health()).resolves.toEqual({
      service: 'beecodeai-server',
      ready: true,
      initialized: true,
    })
  })

  it('accepts and strips additive Server health fields at every response object level', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        service: 'beecodeai-server',
        ready: true,
        initialized: true,
        futureTopLevel: 'additive',
        search: {
          state: 'normal',
          pendingDocuments: 0,
          oldestPendingAt: null,
          futureSearchField: 'additive',
        },
      }),
    )
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.server.health()).resolves.toEqual({
      service: 'beecodeai-server',
      ready: true,
      initialized: true,
      search: { state: 'normal', pendingDocuments: 0, oldestPendingAt: null },
    })
  })

  it.each(['20260816051456-ABC35a4155d9', '20260230051456-6a335a4155d9', '1.0.0'])(
    'rejects non-canonical Server buildId %s',
    async (buildId) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        jsonResponse({ service: 'beecodeai-server', ready: true, initialized: true, buildId }),
      )
      const client = createClient({ url: 'http://server.test:9630' })
      await expect(client.server.health()).rejects.toThrow()
    },
  )

  it.each([
    ['create', { name: 'Workstation' }, { computerId: 31 }],
    ['list', {}, { items: [computer] }],
    ['get', { id: 31 }, computer],
    [
      'installConfig',
      { id: 31 },
      {
        computerId: 31,
        expiresAt: 1_800_000_000_000,
        buildId: '20260816051457-aaaaaaaaaaaa',
        installOptions: [
          {
            serverUrl: 'http://server.tailnet.test:9630',
            daemonInstallConfig: 'beecodeai_eyJjb21wdXRlcklkIjozMX0',
            installCommand: {
              posix:
                "curl -fsSL 'http://server.tailnet.test:9630/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config 'beecodeai_x'",
              windows:
                "iwr 'http://server.tailnet.test:9630/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1 -UseBasicParsing; if ($?) { powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\\beecodeai-install.ps1 -Config 'beecodeai_x' } else { throw '下载安装脚本失败' }",
            },
          },
        ],
      },
    ],
    ['rename', { id: 31, name: 'Renamed' }, { ...computer, name: 'Renamed' }],
    ['delete', { id: 31 }, { deleted: true }],
    ['status', { id: 31 }, statusBody],
    [
      'upgradeDaemon',
      { id: 31, buildId: '20260816051457-bbbbbbbbbbbb' },
      { accepted: true, buildId: '20260816051457-bbbbbbbbbbbb' },
    ],
    [
      'resource',
      { id: 31 },
      {
        isolation: 'cgroup',
        fallbackReason: null,
        systemMemory: { totalBytes: 1000, availableBytes: 380, usedPercent: 62 },
        guard: {
          psi: { memory: 'ok', io: 'ok' },
          limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
        },
        disk: {
          status: 'ok',
          path: '/',
          totalBytes: 1000,
          availableBytes: 600,
          usedBytes: 400,
          warningPercent: 80,
          blockPercent: 95,
          usedPercent: 40,
        },
        btrfs: {
          health: { status: 'not_btrfs', path: '/' },
        },
        thermal: { sensors: [] },
        activeSessionCount: 0,
        sessions: [],
        heavyWorkloads: [],
      },
    ],
    ['runtimeInfo', { id: 31 }, { items: [] }],
  ] as const)('posts computer/%s with the exact body', async (action, body, response) => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(response))
    const client = createClient({ url: 'http://server.test:9630' })

    const module = client.computer as unknown as Record<
      string,
      (params?: Record<string, unknown>) => Promise<unknown>
    >
    await module[action](body)

    expect(fetchMock).toHaveBeenCalledWith(
      `http://server.test:9630/api/computer/${action}`,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    )
  })

  it('preserves resource Session activity fields', async () => {
    const response = {
      isolation: 'cgroup',
      fallbackReason: null,
      systemMemory: { totalBytes: 1000, availableBytes: 380, usedPercent: 62 },
      guard: {
        psi: { memory: 'ok', io: 'ok' },
        limits: { cpuCores: 4, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
      },
      disk: {
        status: 'ok',
        path: '/',
        totalBytes: 1000,
        availableBytes: 600,
        usedBytes: 400,
        warningPercent: 80,
        blockPercent: 95,
        usedPercent: 40,
      },
      btrfs: {
        health: { status: 'not_btrfs', path: '/' },
      },
      thermal: { sensors: [] },
      activeSessionCount: 1,
      sessions: [
        {
          sessionId: 11,
          taskId: 101,
          agentId: 21,
          runtimeType: 'claude',
          taskTitle: 'Task',
          agentName: 'Agent',
          isolation: 'cgroup',
          cpu: { cores: 0.5, quotaCores: 2, throttleRatio: 0 },
          memory: { currentBytes: 100, peakBytes: 200, maxBytes: 300, oomKilled: false },
          io: { readBps: 1, writeBps: 2 },
          pids: { current: 3, max: 4 },
          breaker: { state: 'normal', dimension: null, since: null },
          activity: {
            status: 'turn_running',
            runtimeOutputAgeMs: 1200,
            turnAgeMs: 3400,
            idleDeadlineMs: null,
          },
        },
      ],
      heavyWorkloads: [],
    }
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(response))
    const client = createClient({ url: 'http://server.test:9630' })

    const resource = await client.computer.resource({ id: 31 })

    expect(resource.sessions[0]?.activity).toEqual(response.sessions[0]?.activity)
  })

  it.each([
    { online: true },
    { ok: true },
    { ok: true, computerId: 31 },
    { ...statusBody, computerId: 32 },
    { ...statusBody, buildId: '20260230051456-6a335a4155d9' },
    { ...statusBody, versions: ['not-a-build-id'] },
    { ...statusBody, online: 'yes' },
  ])('rejects a non-canonical computer/status success body: %j', async (response) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(response))
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.computer.status({ id: 31 })).rejects.toThrow()
  })

  it('accepts additive computer/status and runtimeInstall response fields', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ...statusBody, futureStatusField: 'additive' }))
      .mockResolvedValueOnce(jsonResponse({ installing: true, futureInstallField: 'additive' }))
    const client = createClient({ url: 'http://server.test:9630' })

    await expect(client.computer.status({ id: 31 })).resolves.toEqual(statusBody)
    await expect(
      client.computer.runtimeInstall({ id: 31, runtimeType: 'claude' }),
    ).resolves.toEqual({ installing: true })
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://server.test:9630/api/computer/runtimeInstall',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ id: 31, runtimeType: 'claude' }),
      }),
    )
  })

  it('returns the flat Computer product object without internal fields', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(computer))
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.computer.get({ id: 31 })).resolves.toEqual({
      id: 31,
      name: 'Workstation',
      ownerUserId: 7,
      ownerDisplayName: 'Owner',
      reachability: 'online',
      lastSeenAt: 10,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 2,
      daemonInstalledBuildId: null,
      daemonSyncStatus: null,
      daemonLatestBuildId: null,
    })
  })

  it('preserves flat structured errors without fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ code: 'ComputerOffline', message: 'offline', data: { id: 31 } }, 503),
    )
    const client = createClient({ url: 'http://server.test:9630' })

    const error = await client.computer.status({ id: 31 }).catch((e) => e)
    expect(isSdkError(error)).toBe(true)
    expect(error).toMatchObject({
      code: 'ComputerOffline',
      message: 'offline',
      status: 503,
      data: { id: 31 },
    })
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed successful responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ id: 123 }))
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.computer.get({ id: 31 })).rejects.toThrow()
  })
})
