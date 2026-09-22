import { describe, expect, it } from 'vitest'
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
  },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

describe('daemon resource CLI', () => {
  it('uses the daemon transport and prints the raw TOON result', async () => {
    const { result, requests } = await runWithJsonResponse(['daemon', 'resource'], resource)

    expect(result.exitCode).toBe(0)
    expect(requests[0].request.url).toBe(
      'https://daemon.example.test/control/api/daemon/runtime/resource',
    )
    expect(requests[0].body).toEqual({})
    expect(result.stdout).toContain('isolation: cgroup')
    expect(result.stdout).toContain('activeSessionCount: 0')
    expect(result.stdout).toContain('sessions: []')
  })
})
