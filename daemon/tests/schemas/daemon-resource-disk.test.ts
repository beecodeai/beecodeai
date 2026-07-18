import { describe, expect, it } from 'vitest'
import { DaemonResourceSchema } from '../../src/schemas/wire-outbound/daemon-resource'

const base = {
  isolation: 'cgroup',
  fallback_reason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpu_cores: 1, memory_high_bytes: 1, memory_max_bytes: 1 },
  },
  active_session_count: 0,
  sessions: [],
  heavy_workloads: [],
}

describe('DaemonResourceSchema disk capacity', () => {
  it('exposes an unavailable disk state without fabricated capacity numbers', () => {
    expect(
      DaemonResourceSchema.parse({
        ...base,
        disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
      }).disk,
    ).toEqual({ status: 'unavailable', path: '/data/tasks', error: 'permission denied' })
  })
})
