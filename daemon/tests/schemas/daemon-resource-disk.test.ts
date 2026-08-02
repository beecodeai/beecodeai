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

describe('DaemonResourceSchema disk capacity', () => {
  it('exposes an unavailable disk state without fabricated capacity numbers', () => {
    expect(
      DaemonResourceSchema.parse({
        ...base,
        disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
      }).disk,
    ).toEqual({ status: 'unavailable', path: '/data/tasks', error: 'permission denied' })
  })

  it('preserves the thermal sensor snapshot returned to system monitoring', () => {
    const result = DaemonResourceSchema.parse({
      ...base,
      disk: { status: 'unavailable', path: '/data/tasks', error: 'permission denied' },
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
