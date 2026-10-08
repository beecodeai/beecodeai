import { describe, expect, it } from 'vitest'
import { DaemonResourceSchema } from '../../src/schemas/wire-outbound/daemon-resource'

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

describe('DaemonResourceSchema systemCpu / filesystemType', () => {
  it('接受宿主 CPU 使用率与 CPU 核数', () => {
    const parsed = DaemonResourceSchema.parse({
      ...base,
      systemCpu: { cores: 16, usedPercent: 20.5 },
      btrfs: { health: { status: 'not_btrfs', path: '/data/tasks', filesystemType: 'ext4' } },
    })

    expect(parsed.systemCpu).toEqual({ cores: 16, usedPercent: 20.5 })
    expect(parsed.btrfs.health).toMatchObject({ status: 'not_btrfs', filesystemType: 'ext4' })
  })

  it('systemCpu 缺省（旧 daemon）不影响整体解析', () => {
    const parsed = DaemonResourceSchema.parse({
      ...base,
      btrfs: { health: { status: 'unavailable', path: '/data/tasks', error: 'timeout' } },
    })

    expect(parsed.systemCpu).toBeUndefined()
  })
})
