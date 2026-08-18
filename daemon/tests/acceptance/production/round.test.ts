import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import {
  buildAcceptanceLoginProfile,
  isCanonicalDaemonHealth,
  resolveProductionDaemonExecutable,
  resolveProductionDaemonLaunch,
  resolveProductionServerLaunch,
  runProductionRound,
  serverRpc,
} from '../../../src/acceptance/production/round'

describe('production round process/readiness orchestration', () => {
  it('removes the filesystem isolation when PostgreSQL provisioning cannot start', async () => {
    const before = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith('beecodeai-production-round-91-')),
    )
    const appUrl = process.env.PG17_APP_DATABASE_URL
    delete process.env.PG17_APP_DATABASE_URL
    try {
      await expect(runProductionRound(91, async () => undefined)).rejects.toThrow(
        'PG17_APP_DATABASE_URL is required for production acceptance',
      )
    } finally {
      if (appUrl === undefined) delete process.env.PG17_APP_DATABASE_URL
      else process.env.PG17_APP_DATABASE_URL = appUrl
    }
    const after = (await readdir(tmpdir())).filter((name) =>
      name.startsWith('beecodeai-production-round-91-'),
    )
    expect(after.filter((name) => !before.has(name))).toEqual([])
  })

  it('appends the acceptance host PATH without replacing the session wrapper prefix', () => {
    expect(buildAcceptanceLoginProfile("/opt/runtime's/bin:/usr/bin")).toBe(
      "export PATH=\"$PATH\":'/opt/runtime'\"'\"'s/bin:/usr/bin'\n",
    )
  })

  it('runs the compiled Server with Node even when the acceptance runner uses Bun', () => {
    expect(resolveProductionServerLaunch('/repo')).toEqual({
      command: 'node',
      args: ['/repo/server/dist/index.js'],
    })
  })

  it('accepts the compiled Daemon health response with its canonical build ID', () => {
    expect(
      isCanonicalDaemonHealth(
        {
          ok: true,
          computerId: 483267,
          buildId: '20260816223137-ffa8f34d6b21',
        },
        483267,
      ),
    ).toBe(true)
    expect(
      isCanonicalDaemonHealth(
        { ok: true, computerId: 483267, buildId: 'development-build' },
        483267,
      ),
    ).toBe(false)
  })

  it('runs the x64 single-file Daemon artifact through the explicit daemon command', () => {
    expect(resolveProductionDaemonExecutable('/repo')).toBe(
      '/repo/daemon/dist/production/beecodeai-linux-x64',
    )
    expect(resolveProductionDaemonLaunch('/repo')).toEqual({
      command: '/repo/daemon/dist/production/beecodeai-linux-x64',
      args: ['daemon', 'run'],
    })
  })

  it('runs an installed release Daemon when an explicit executable is provided', () => {
    expect(resolveProductionDaemonExecutable('/repo', '/usr/local/bin/beecodeai')).toBe(
      '/usr/local/bin/beecodeai',
    )
    expect(resolveProductionDaemonLaunch('/repo', '/usr/local/bin/beecodeai')).toEqual({
      command: '/usr/local/bin/beecodeai',
      args: ['daemon', 'run'],
    })
  })

  it('starts compiled Server and Daemon through canonical readiness and always cleans in reverse order', async () => {
    const order: string[] = []
    const result = await runProductionRound(
      1,
      async ({ computerId, requestFacts }) => {
        order.push(`execute:${computerId}:${requestFacts.length}`)
      },
      {
        createIsolation: async () => ({
          root: '/tmp/round-1',
          serverDatabaseName: 'beecodeai_test_rround1',
          serverDatabaseUrl: 'postgresql://app:TEST_ONLY_FAKE_pw@pg17/round1',
          daemonRoot: '/tmp/round-1/daemon',
        }),
        startServer: (_isolation, _port, onRequestFact) => {
          order.push('startServer')
          onRequestFact({
            endpointRole: 'server',
            requestId: 's',
            method: 'POST',
            path: '/api/server/health',
            status: 200,
            at: 1,
          })
          return { pid: 1 }
        },
        waitServer: async () => {
          order.push('serverHealth')
          return { service: 'beecodeai-server', ready: true }
        },
        createComputer: async () => {
          order.push('computerCreate')
          return 483267
        },
        writeDaemonConfig: async () => order.push('writeConfig'),
        startDaemon: (_isolation, onRequestFact) => {
          order.push('startDaemon')
          onRequestFact({
            endpointRole: 'daemon',
            requestId: 'd',
            method: 'POST',
            path: '/api/daemon/computer/health',
            status: 200,
            at: 2,
          })
          return { pid: 2 }
        },
        waitDaemon: async () => {
          order.push('daemonHealth')
        },
        waitRegistered: async () => {
          order.push('serverStatus')
        },
        stopProcess: async (process: { pid: number }) => order.push(`stop:${process.pid}`),
        removeIsolation: async () => order.push('removeIsolation'),
      },
    )

    expect(result).toMatchObject({ round: 1, computerId: 483267, cleanupConfirmed: true })
    expect(order).toEqual([
      'startServer',
      'serverHealth',
      'computerCreate',
      'writeConfig',
      'startDaemon',
      'daemonHealth',
      'serverStatus',
      'execute:483267:2',
      'stop:2',
      'stop:1',
      'removeIsolation',
    ])
  })

  it('SIGKILLs and replaces the installed Daemon while preserving the production round', async () => {
    const order: string[] = []
    let daemonPid = 20
    await runProductionRound(
      3,
      async ({ restartDaemon }) => {
        const restarted = await restartDaemon()
        expect(restarted).toEqual({ previousPid: 20, currentPid: 21 })
      },
      {
        createIsolation: async () => ({
          root: '/tmp/round-3',
          serverDatabaseName: 'beecodeai_test_rround3',
          serverDatabaseUrl: 'postgresql://app:TEST_ONLY_FAKE_pw@pg17/round3',
          daemonRoot: '/tmp/round-3/daemon',
        }),
        startServer: () => ({ pid: 10 }),
        waitServer: async () => undefined,
        createComputer: async () => 772654,
        writeDaemonConfig: async () => undefined,
        startDaemon: () => ({ pid: daemonPid++ }),
        waitDaemon: async () => order.push('daemon-ready'),
        waitRegistered: async () => order.push('registered'),
        killProcess: async (process: { pid: number }) => order.push(`kill:${process.pid}`),
        stopProcess: async (process: { pid: number }) => order.push(`stop:${process.pid}`),
        removeIsolation: async () => order.push('removeIsolation'),
      },
    )

    expect(order).toEqual([
      'daemon-ready',
      'registered',
      'kill:20',
      'daemon-ready',
      'registered',
      'stop:21',
      'stop:10',
      'removeIsolation',
    ])
  })
})

it('reports failed operations only after attempting every cleanup step', async () => {
  const order: string[] = []
  const promise = runProductionRound(
    2,
    async () => {
      order.push('execute')
      throw new Error('runtime failed')
    },
    {
      createIsolation: async () => ({
        root: '/tmp/round-2',
        serverDatabaseName: 'beecodeai_test_rround2',
        serverDatabaseUrl: 'postgresql://app:TEST_ONLY_FAKE_pw@pg17/round2',
        daemonRoot: '/tmp/round-2/daemon',
      }),
      startServer: () => ({ pid: 1 }),
      waitServer: async () => undefined,
      createComputer: async () => 772653,
      writeDaemonConfig: async () => undefined,
      startDaemon: () => ({ pid: 2 }),
      waitDaemon: async () => undefined,
      waitRegistered: async () => undefined,
      stopProcess: async (process: { pid: number }) => {
        order.push(`stop:${process.pid}`)
        if (process.pid === 2) throw new Error('daemon stop failed')
      },
      removeIsolation: async () => order.push('removeIsolation'),
    },
  )

  await expect(promise).rejects.toMatchObject({
    message: 'runtime failed',
    evidence: {
      round: 2,
      computerId: 772653,
      cleanupConfirmed: false,
      cleanupIssues: ['Daemon cleanup failed'],
    },
  })
  expect(order).toEqual(['execute', 'stop:2', 'stop:1', 'removeIsolation'])
})

it('preserves only bounded canonical RPC code and message on errors', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        code: 'OutcomeUnknown',
        message: 'Agent self-test terminal outcome is unknown',
        data: { token: 'secret-must-not-escape' },
      }),
      { status: 504, headers: { 'content-type': 'application/json' } },
    ),
  )
  await expect(serverRpc('http://server', 'agent/selfTest', {})).rejects.toThrow(
    'agent/selfTest failed with 504: OutcomeUnknown: Agent self-test terminal outcome is unknown',
  )

  fetchMock.mockResolvedValueOnce(
    new Response(JSON.stringify({ code: 'OutcomeUnknown', message: 'secret-must-not-escape\n' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    }),
  )
  await expect(serverRpc('http://server', 'agent/selfTest', {})).rejects.toThrow(
    'agent/selfTest failed with 500',
  )
  fetchMock.mockRestore()
})
