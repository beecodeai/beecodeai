import { describe, expect, it } from 'vitest'
import {
  runtimeInfoClientResponse,
  runtimeInfoResponse,
  sessionStatusResponse,
} from '../src/transient-schemas'

describe('session status transient schema', () => {
  it('accepts the immutable checkpoint fact for active and inactive Sessions', () => {
    const checkpoint = {
      runtimeType: 'claude',
      runtimeSessionId: 'runtime-1',
      lastConsumedEventId: 12,
      taskId: 1013,
      agentId: 603396,
    }
    expect(
      sessionStatusResponse.parse({
        sessions: [
          {
            sessionId: 335153,
            runtimePresent: true,
            lastStatus: 'idle',
            workdir: '/runtime/workdir',
            checkpoint,
          },
          {
            sessionId: 549306,
            runtimePresent: false,
            lastStatus: 'not_running',
            checkpoint: null,
          },
        ],
      }),
    ).toEqual({
      sessions: [
        {
          sessionId: 335153,
          runtimePresent: true,
          lastStatus: 'idle',
          workdir: '/runtime/workdir',
          checkpoint,
        },
        {
          sessionId: 549306,
          runtimePresent: false,
          lastStatus: 'not_running',
          checkpoint: null,
        },
      ],
    })
  })

  it('rejects status items that omit the checkpoint fact', () => {
    expect(() =>
      sessionStatusResponse.parse({
        sessions: [
          {
            sessionId: 335153,
            runtimePresent: false,
            lastStatus: 'not_running',
          },
        ],
      }),
    ).toThrow()
  })
})

describe('runtime info transient schema', () => {
  const item = {
    type: 'claude',
    supportsBuiltinModels: true,
    included: true,
    deliveryLevel: 'required' as const,
    execution: 'externalProduct' as const,
    registered: true,
    availability: 'available' as const,
    installable: true,
    installing: false,
    version: '2.1.289',
  }

  it('accepts latestVersion and updateAvailable from the daemon', () => {
    const parsed = runtimeInfoResponse.parse({
      items: [{ ...item, latestVersion: '2.1.300', updateAvailable: true }],
    })
    expect(parsed.items[0]).toMatchObject({ latestVersion: '2.1.300', updateAvailable: true })
  })

  it('forwards the update fields to the client and still requires name', () => {
    const parsed = runtimeInfoClientResponse.parse({
      items: [{ ...item, name: 'Claude Code', latestVersion: '2.1.300', updateAvailable: true }],
    })
    expect(parsed.items[0]).toMatchObject({ latestVersion: '2.1.300', updateAvailable: true })
    expect(() =>
      runtimeInfoClientResponse.parse({ items: [{ ...item, latestVersion: '2.1.300' }] }),
    ).toThrow()
  })
})
