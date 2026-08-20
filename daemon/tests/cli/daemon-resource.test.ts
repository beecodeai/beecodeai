import { describe, expect, it } from 'vitest'
import {
  HEAVY_WORKLOAD_COLUMNS,
  SESSION_RESOURCE_COLUMNS,
} from '../../src/cli/commands/daemon-resource.js'
import { runWithJsonResponse } from './run-cli-test-helpers'

const resource = {
  isolation: 'cgroup',
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 2, memoryHighBytes: 1024, memoryMaxBytes: 2048 },
  },
  disk: { status: 'warning', usedPercent: 85, availableBytes: 1024, totalBytes: 2048 },
  btrfs: {
    health: { status: 'not_btrfs' },
    subvolumes: { status: 'unavailable', error: 'not available' },
  },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

describe('daemon resource CLI', () => {
  it('uses the daemon transport and invocation writer', async () => {
    const { result, requests } = await runWithJsonResponse(['daemon', 'resource'], resource)

    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(
      'https://daemon.example.test/control/api/daemon/runtime/resource',
    )
    expect(requests[0].body).toEqual({})
    expect(result.stdout).toContain('隔离模式: cgroup')
  })

  it('keeps the complete resource table contracts', () => {
    expect(SESSION_RESOURCE_COLUMNS.map((column) => column.key)).toContain('isolation')
    expect(HEAVY_WORKLOAD_COLUMNS.map((column) => column.key)).toEqual([
      'name',
      'alive',
      'memory',
      'cpu',
      'io',
      'pids',
    ])
  })
})
