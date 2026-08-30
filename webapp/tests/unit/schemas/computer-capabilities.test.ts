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
          subvolumes: { status: 'unavailable', error: 'unsupported' },
        },
        thermal: { sensors: [] },
        activeSessionCount: 0,
        sessions: [],
        heavyWorkloads: [],
      }).guard.psi,
    ).toEqual({ memory: 'unavailable', io: 'unavailable' })
  })

  it('preserves Runtime delivery level from the daemon manifest', () => {
    expect(
      RuntimeInfoSchema.parse({
        type: 'claude',
        name: 'Claude Code',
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
