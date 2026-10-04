import { describe, expect, it } from 'vitest'
import {
  DaemonResourceSchema,
  RuntimeInfoSchema,
} from '../../../src/lib/schemas/computer-capabilities'

describe('computer capability schemas', () => {
  it('accepts macOS unavailable PSI levels', () => {
    expect(
      DaemonResourceSchema.parse({
        isolation: 'noop',
        fallbackReason: 'non-linux',
        guard: {
          psi: { memory: 'unavailable', io: 'unavailable' },
          limits: { cpuCores: 0, memoryHighBytes: 0, memoryMaxBytes: 0 },
        },
        disk: { status: 'unavailable', path: '/', error: 'unsupported' },
        btrfs: {
          health: { status: 'unavailable', path: '/', error: 'unsupported' },
        },
        thermal: { sensors: [] },
        activeSessionCount: 0,
        sessions: [],
        heavyWorkloads: [],
      }).guard.psi,
    ).toEqual({ memory: 'unavailable', io: 'unavailable' })
  })

  it('accepts optional systemMemory and leaves it undefined when absent', () => {
    const base = {
      isolation: 'noop' as const,
      fallbackReason: 'non-linux',
      guard: {
        psi: { memory: 'unavailable' as const, io: 'unavailable' as const },
        limits: { cpuCores: 0, memoryHighBytes: 0, memoryMaxBytes: 0 },
      },
      disk: { status: 'unavailable' as const, path: '/', error: 'unsupported' },
      btrfs: { health: { status: 'not_btrfs' as const, path: '/' } },
      thermal: { sensors: [] },
      activeSessionCount: 0,
      sessions: [],
      heavyWorkloads: [],
    }
    expect(
      DaemonResourceSchema.parse({
        ...base,
        systemMemory: { totalBytes: 1000, availableBytes: 380, usedPercent: 62 },
      }).systemMemory,
    ).toEqual({ totalBytes: 1000, availableBytes: 380, usedPercent: 62 })
    expect(DaemonResourceSchema.parse(base).systemMemory).toBeUndefined()
  })

  it('preserves Runtime delivery level from the daemon manifest', () => {
    expect(
      RuntimeInfoSchema.parse({
        type: 'claude',
        supportsBuiltinModels: true,
        included: true,
        execution: 'externalProduct',
        deliveryLevel: 'required',
        registered: true,
        availability: 'available',
        installable: true,
        installing: false,
      }).deliveryLevel,
    ).toBe('required')
  })
})
