import { describe, expect, it } from 'vitest'
import { resourceResponse } from '../../src/transient-schemas'

const base = {
  isolation: 'cgroup',
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 12.8, memoryHighBytes: 1, memoryMaxBytes: 2 },
  },
  disk: { status: 'unavailable', path: '', error: 'permission denied' },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

describe('resourceResponse schema', () => {
  it('preserves systemCpu and not_btrfs filesystemType', () => {
    const parsed = resourceResponse.parse({
      ...base,
      systemCpu: { cores: 16, usedPercent: 20.5 },
      btrfs: { health: { status: 'not_btrfs', path: '/data/tasks', filesystemType: 'ext4' } },
    })

    expect(parsed.systemCpu).toEqual({ cores: 16, usedPercent: 20.5 })
    expect(parsed.btrfs.health).toMatchObject({ status: 'not_btrfs', filesystemType: 'ext4' })
  })

  it('accepts an older daemon without systemCpu', () => {
    const parsed = resourceResponse.parse({
      ...base,
      btrfs: { health: { status: 'unavailable', path: '/data/tasks', error: 'timeout' } },
    })

    expect(parsed.systemCpu).toBeUndefined()
  })
})
