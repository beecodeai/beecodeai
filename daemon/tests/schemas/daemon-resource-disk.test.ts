import { describe, expect, it } from 'vitest'
import { DaemonResourceSchema } from '../../src/schemas/wire-outbound/daemon-resource'

const base = {
  isolation: 'cgroup',
  fallbackReason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpuCores: 1, memoryHighBytes: 1, memory_maxBytes: 1 },
  },
  thermal: { sensors: [] },
  activeSessionCount: 0,
  sessions: [],
  heavyWorkloads: [],
}

const btrfs = {
  health: {
    status: 'warning',
    path: '/data/tasks',
    metadataRunway: {
      chunks: 7.5,
      currentChunks: 5.5,
      expandableChunks: 2,
      chunkSizeBytes: 1_073_741_824,
      warningChunks: 8,
      criticalChunks: 4,
    },
  },
  subvolumes: {
    status: 'ok',
    total: 168,
    task: 140,
    nested: 36,
    expiredClosed: 4,
  },
}

describe('DaemonResourceSchema disk capacity', () => {
  it('preserves compact Btrfs runway and subvolume status', () => {
    expect(
      DaemonResourceSchema.parse({
        ...base,
        disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
        btrfs,
      }).btrfs,
    ).toEqual(btrfs)
  })

  it('exposes an unavailable disk state without fabricated capacity numbers', () => {
    expect(
      DaemonResourceSchema.parse({
        ...base,
        disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
        btrfs,
      }).disk,
    ).toEqual({ status: 'unavailable', path: '/data/tasks', error: 'permission denied' })
  })

  it('preserves the thermal sensor snapshot returned to system monitoring', () => {
    const result = DaemonResourceSchema.parse({
      ...base,
      disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
      btrfs,
      thermal: {
        sensors: [
          {
            id: 'cpu.package',
            category: 'cpu',
            source: 'hwmon',
            driver: 'k10temp',
            label: 'Tctl',
            inputMillicelsius: 80500,
            warningMillicelsius: 80000,
            criticalMillicelsius: 90000,
            status: 'warning',
            hardware: {
              maxMillicelsius: null,
              criticalMillicelsius: null,
              alarm: null,
            },
            error: null,
          },
        ],
      },
    })

    expect(result.thermal.sensors[0]).toMatchObject({
      id: 'cpu.package',
      status: 'warning',
      warningMillicelsius: 80000,
    })
  })
})
