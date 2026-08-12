import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, isSdkError } from '@/lib/sdk'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const computer = {
  id: 'computer-1',
  display_name: 'Workstation',
  deleted_at: null,
  created_at: 1,
  updated_at: 2,
  daemon_endpoint: 'http://must-not-leak:9628',
}

describe('Computer SDK HTTP contract', () => {
  afterEach(() => vi.restoreAllMocks())

  it('uses POST server/health with an empty body and validates identity', async () => {
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        jsonResponse({ service: 'beecodeai-server', version: '1.0.0', ready: true }),
      )
    const client = createClient({ url: 'http://server.test:9630' })

    await expect(client.server.health()).resolves.toEqual({
      service: 'beecodeai-server',
      version: '1.0.0',
      ready: true,
    })
    expect(fetchMock).toHaveBeenCalledWith(
      'http://server.test:9630/api/server/health',
      expect.objectContaining({ method: 'POST', body: '{}' }),
    )
  })

  it.each([
    [
      'create',
      { display_name: 'Workstation' },
      { computer_id: 'computer-1', install_command: 'install' },
    ],
    ['list', {}, [computer]],
    ['get', { id: 'computer-1' }, computer],
    [
      'rename',
      { id: 'computer-1', display_name: 'Renamed' },
      { ...computer, display_name: 'Renamed' },
    ],
    ['delete', { id: 'computer-1' }, { deleted: true }],
    ['status', { computer_id: 'computer-1' }, { online: true }],
    [
      'resource',
      { computer_id: 'computer-1', include_btrfs: true },
      {
        isolation: 'cgroup',
        fallback_reason: null,
        guard: {
          psi: { memory: 'ok', io: 'ok' },
          limits: { cpu_cores: 4, memory_high_bytes: 1024, memory_max_bytes: 2048 },
        },
        disk: {
          status: 'ok',
          path: '/',
          total_bytes: 1000,
          available_bytes: 600,
          used_bytes: 400,
          warning_percent: 80,
          block_percent: 95,
          used_percent: 40,
        },
        btrfs: {
          health: { status: 'not_btrfs', path: '/' },
          subvolumes: { status: 'ok', total: 0, task: 0, nested: 0, expired_closed: 0 },
        },
        thermal: { sensors: [] },
        active_session_count: 0,
        sessions: [],
        heavy_workloads: [],
      },
    ],
    ['runtime_info', { computer_id: 'computer-1' }, { runtime_infos: [] }],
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

  it('strips daemon_endpoint from the Computer product object', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(computer))
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.computer.get({ id: 'computer-1' })).resolves.toEqual({
      id: 'computer-1',
      display_name: 'Workstation',
      deleted_at: null,
      created_at: 1,
      updated_at: 2,
    })
  })

  it('preserves flat structured errors without fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        { code: 'ComputerOffline', message: 'offline', data: { id: 'computer-1' } },
        503,
      ),
    )
    const client = createClient({ url: 'http://server.test:9630' })

    const error = await client.computer.status({ computer_id: 'computer-1' }).catch((e) => e)
    expect(isSdkError(error)).toBe(true)
    expect(error).toMatchObject({
      code: 'ComputerOffline',
      message: 'offline',
      status: 503,
      data: { id: 'computer-1' },
    })
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects malformed successful responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ id: 123 }))
    const client = createClient({ url: 'http://server.test:9630' })
    await expect(client.computer.get({ id: 'computer-1' })).rejects.toThrow()
  })
})
