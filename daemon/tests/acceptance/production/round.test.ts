import { describe, expect, it } from 'vitest'
import { runProductionRound } from '../../../src/acceptance/production/round'

describe('production round process/readiness orchestration', () => {
  it('starts compiled Server and Daemon through canonical readiness and always cleans in reverse order', async () => {
    const order: string[] = []
    const result = await runProductionRound(
      1,
      async ({ computerId }) => {
        order.push(`execute:${computerId}`)
      },
      {
        createIsolation: async () => ({
          root: '/tmp/round-1',
          serverDb: '/tmp/round-1/server.db',
          daemonRoot: '/tmp/round-1/daemon',
        }),
        startServer: () => {
          order.push('startServer')
          return { pid: 1 }
        },
        waitServer: async () => {
          order.push('serverHealth')
          return { service: 'beecodeai-server', version: '0.1.0', ready: true }
        },
        createComputer: async () => {
          order.push('computerCreate')
          return 'computer_1'
        },
        writeDaemonConfig: async () => order.push('writeConfig'),
        startDaemon: () => {
          order.push('startDaemon')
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

    expect(result).toMatchObject({ round: 1, computerId: 'computer_1', cleanupConfirmed: true })
    expect(order).toEqual([
      'startServer',
      'serverHealth',
      'computerCreate',
      'writeConfig',
      'startDaemon',
      'daemonHealth',
      'serverStatus',
      'execute:computer_1',
      'stop:2',
      'stop:1',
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
        serverDb: '/tmp/round-2/server.db',
        daemonRoot: '/tmp/round-2/daemon',
      }),
      startServer: () => ({ pid: 1 }),
      waitServer: async () => undefined,
      createComputer: async () => 'computer-2',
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
      computerId: 'computer-2',
      cleanupConfirmed: false,
      cleanupIssues: ['Daemon cleanup failed'],
    },
  })
  expect(order).toEqual(['execute', 'stop:2', 'stop:1', 'removeIsolation'])
})
