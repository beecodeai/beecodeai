import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CheckupService } from '../../src/checkup.js'
import { readCloudManifest } from '../../src/cloud-manifest.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createSecretBox } from '../../src/secret-box.js'
import { readUsageStatsEnabled } from '../../src/server-config.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
beforeEach(async () => {
  target = await openTestDatabase('checkup_service')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await target.cleanup()
})

function service(options: {
  fetcher: typeof fetch
  firstDelayMs?: number
  intervalMs?: number
  db?: ServerDatabase
  isUsageStatsEnabled?: () => Promise<boolean>
}) {
  return new CheckupService({
    db: options.db ?? target.database,
    serverId: '0123456789abcdef0123456789abcdef',
    buildId: '20261114120000-abcdef123456',
    origin: 'https://code-qa.ezboti.com',
    isInitialized: async () => false,
    isComputerReachable: () => false,
    fetcher: options.fetcher,
    ...(options.isUsageStatsEnabled ? { isUsageStatsEnabled: options.isUsageStatsEnabled } : {}),
    ...(options.firstDelayMs === undefined ? {} : { firstDelayMs: options.firstDelayMs }),
    ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
  })
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

it('posts the 11-field payload to {origin}/api/server/checkup', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return new Response('{}', { status: 200 })
  }) as typeof fetch

  await service({ fetcher }).reportOnce()

  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe('https://code-qa.ezboti.com/api/server/checkup')
  expect(calls[0]?.init.method).toBe('POST')
  expect(calls[0]?.init.headers).toEqual({ 'content-type': 'application/json' })
  expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
    serverId: '0123456789abcdef0123456789abcdef',
    buildId: '20261114120000-abcdef123456',
    stage: 'uninitialized',
    blockedBy: null,
    computersCount: 0,
    onlineComputersCount: 0,
    tasksCount: 0,
    usersCount: 0,
    gitReposCount: 0,
    lastTaskActiveAt: null,
    runtimeTypes: null,
  })
})

it('skips the request when the server setting is disabled', async () => {
  let sent = 0
  const fetcher = (async () => {
    sent += 1
    return new Response('{}')
  }) as unknown as typeof fetch

  await service({ fetcher, isUsageStatsEnabled: async () => false }).reportOnce()

  expect(sent).toBe(0)
})

it('skips the request when reading the server setting fails', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  let sent = 0
  const fetcher = (async () => {
    sent += 1
    return new Response('{}')
  }) as unknown as typeof fetch

  await service({
    fetcher,
    isUsageStatsEnabled: async () => {
      throw new Error('db down')
    },
  }).reportOnce()

  expect(sent).toBe(0)
  expect(info).toHaveBeenCalledWith('[checkup] 读取运行统计开关失败，本次跳过', 'db down')
})

describe('运行统计开关（真实 DB + 环境变量）', () => {
  const KEY = 'BEECODEAI_SERVER_USAGE_STATS'

  afterEach(() => {
    delete process.env[KEY]
  })

  function envService(fetcher: typeof fetch) {
    const box = createSecretBox()
    return service({
      fetcher,
      isUsageStatsEnabled: () => readUsageStatsEnabled(target.database.orm, box),
    })
  }

  it('明确的关闭值不发请求，开启值、非法值和空串都按默认开启发送', async () => {
    let sent = 0
    const fetcher = (async () => {
      sent += 1
      return new Response('{}')
    }) as unknown as typeof fetch

    process.env[KEY] = '0'
    await envService(fetcher).reportOnce()
    expect(sent).toBe(0)

    process.env[KEY] = 'false'
    await envService(fetcher).reportOnce()
    expect(sent).toBe(0)

    process.env[KEY] = 'true'
    await envService(fetcher).reportOnce()
    expect(sent).toBe(1)

    process.env[KEY] = 'disable'
    await envService(fetcher).reportOnce()
    expect(sent).toBe(2)

    process.env[KEY] = ''
    await envService(fetcher).reportOnce()
    expect(sent).toBe(3)
  })
})

it('logs a non-2xx response without throwing', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const fetcher = (async () => new Response('', { status: 429 })) as unknown as typeof fetch
  await expect(service({ fetcher }).reportOnce()).resolves.toBeUndefined()
  expect(info).toHaveBeenCalledWith('[checkup] 检查配置更新（HTTP 429），本次跳过')
})

it('drops the whole report when collection fails, without sending', async () => {
  const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
  let sent = 0
  const fetcher = (async () => {
    sent += 1
    return new Response('{}')
  }) as unknown as typeof fetch
  const broken = {
    orm: {
      select() {
        throw new Error('db down')
      },
    },
  } as unknown as ServerDatabase

  await service({ fetcher, db: broken }).reportOnce()

  expect(sent).toBe(0)
  expect(info).toHaveBeenCalledWith('[checkup] 检查配置更新失败，本次跳过', 'db down')
})

it('stages the engine policy returned by a 2xx response', async () => {
  const fetcher = (async () =>
    new Response(
      JSON.stringify({
        manifest: {
          engines: [{ type: 'claude', order: 10, compat: { min: null, max: '2.1.300' } }],
          artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
        },
      }),
      { status: 200 },
    )) as unknown as typeof fetch

  await service({ fetcher }).reportOnce()

  expect(await readCloudManifest(target.database.orm)).toEqual({
    engines: [{ type: 'claude', order: 10, compat: { min: null, max: '2.1.300' } }],
    artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
  })
})

it('keeps the last staged manifest for null/invalid/non-2xx responses', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  const responses = [
    new Response(
      JSON.stringify({
        manifest: { engines: [], artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai' },
      }),
      { status: 200 },
    ),
    new Response(JSON.stringify({ manifest: null }), { status: 200 }),
    new Response('not-json', { status: 200 }),
    new Response('', { status: 500 }),
    new Response('', { status: 500 }),
  ]
  let index = 0
  const fetcher = (async () => {
    const response = responses[index]
    index += 1
    if (response === undefined) throw new Error('too many checkups')
    return response
  }) as unknown as typeof fetch
  const checkup = service({ fetcher })

  await checkup.reportOnce()
  for (let call = 1; call < 4; call += 1) {
    await checkup.reportOnce()
    expect(await readCloudManifest(target.database.orm)).toEqual({
      engines: [],
      artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
    })
  }
  expect(index).toBe(responses.length)
})

describe('scheduling', () => {
  it('reports after the first delay, then on the interval, and stops cleanly', async () => {
    let sent = 0
    const fetcher = (async () => {
      sent += 1
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const checkup = service({ fetcher, firstDelayMs: 20, intervalMs: 40 })

    checkup.start()
    await waitFor(() => sent >= 1)
    await waitFor(() => sent >= 3)
    checkup.stop()
    const atStop = sent
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(sent).toBe(atStop)
  })

  it('is idempotent: starting twice does not double the timer', async () => {
    let sent = 0
    const fetcher = (async () => {
      sent += 1
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    const checkup = service({ fetcher, firstDelayMs: 20, intervalMs: 10_000 })

    checkup.start()
    checkup.start()
    await waitFor(() => sent >= 1)
    checkup.stop()
    const atStop = sent
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(sent).toBe(atStop)
  })
})

it('提前触发与并发下载等待同一轮重试，完成后不再提前上报', async () => {
  const bodies: unknown[] = []
  const fetcher = (async (_url: string, options: RequestInit) => {
    bodies.push(options.body)
    if (bodies.length === 1) throw new Error('connection reset')
    return Response.json({ manifest: { engines: [], artifactsBaseUrl: 'https://cdn.example' } })
  }) as unknown as typeof fetch
  const checkup = service({ fetcher })
  checkup.start()
  try {
    const first = checkup.ensureFirstReport()
    await checkup.ensureFirstReport()
    expect((await readCloudManifest(target.database.orm))?.artifactsBaseUrl).toBe(
      'https://cdn.example',
    )
    await first
    await checkup.ensureFirstReport()
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toBe(bodies[0])
  } finally {
    checkup.stop()
  }
})

it('重试前关闭运行统计就不再发送', async () => {
  let enabled = true
  const fetcher = vi.fn(async () => {
    enabled = false
    return new Response(null, { status: 503 })
  })
  await service({
    fetcher: fetcher as unknown as typeof fetch,
    isUsageStatsEnabled: async () => enabled,
  }).reportOnce()
  expect(fetcher).toHaveBeenCalledTimes(1)
})
