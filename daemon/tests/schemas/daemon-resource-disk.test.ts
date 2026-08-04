import { describe, expect, it } from 'vitest'
import { DaemonResourceSchema } from '../../src/schemas/wire-outbound/daemon-resource'

const base = {
  isolation: 'cgroup',
  fallback_reason: null,
  guard: {
    psi: { memory: 'ok', io: 'ok' },
    limits: { cpu_cores: 1, memory_high_bytes: 1, memory_max_bytes: 1 },
  },
  thermal: { sensors: [] },
  active_session_count: 0,
  sessions: [],
  heavy_workloads: [],
}

const btrfs = {
  health: {
    status: 'warning',
    path: '/data/tasks',
    metadata_runway: {
      chunks: 7.5,
      current_chunks: 5.5,
      expandable_chunks: 2,
      chunk_size_bytes: 1_073_741_824,
      warning_chunks: 8,
      critical_chunks: 4,
    },
  },
  subvolumes: {
    status: 'ok',
    total: 168,
    task: 140,
    nested: 36,
    expired_closed: 4,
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
            input_millicelsius: 80500,
            warning_millicelsius: 80000,
            critical_millicelsius: 90000,
            status: 'warning',
            hardware: {
              max_millicelsius: null,
              critical_millicelsius: null,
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
      warning_millicelsius: 80000,
    })
  })
})
