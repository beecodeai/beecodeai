import { describe, expect, it } from 'vitest'
import { runReadinessRound } from '../../../src/acceptance/production/round'

describe('production round process/readiness orchestration', () => {
  it('starts compiled Server and Daemon through canonical readiness and always cleans in reverse order', async () => {
    const order: string[] = []
    const result = await runReadinessRound(1, {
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
    })

    expect(result).toMatchObject({ round: 1, computerId: 'computer_1', cleanupConfirmed: true })
    expect(order).toEqual([
      'startServer',
      'serverHealth',
      'computerCreate',
      'writeConfig',
      'startDaemon',
      'daemonHealth',
      'serverStatus',
      'stop:2',
      'stop:1',
      'removeIsolation',
    ])
  })
})
