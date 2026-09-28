import { describe, expect, it } from 'vitest'
import type { ComputerHealthEntry } from '@/services/computer-store'
import { deriveResourceFact, deriveWorkdirFact } from '@/services/session-info-facts'
import type { SessionStatusEntry } from '@/services/session-status-store'

const sessionResource = (sessionId: string, currentBytes: number, currentPids: number) => ({
  sessionId,
  memory: { currentBytes },
  pids: { current: currentPids },
})

function health(overrides: Partial<ComputerHealthEntry> = {}): ComputerHealthEntry {
  return {
    reachability: 'online',
    resource: {
      sessions: [sessionResource('target', 123, 4)],
    } as ComputerHealthEntry['resource'],
    health: null,
    errorCode: null,
    error: null,
    fetchedAt: 100,
    loading: false,
    ...overrides,
  }
}

function status(overrides: Partial<SessionStatusEntry> = {}): SessionStatusEntry {
  return { loading: false, value: null, errorCode: null, error: null, ...overrides }
}

describe('Session info runtime fact projection', () => {
  it('projects a resource PermissionDenied as the owner-only hidden fact', () => {
    expect(deriveResourceFact(health({ errorCode: 'PermissionDenied', error: null }), 1)).toEqual({
      status: 'hidden',
      message: '资源详情仅负责人可见',
    })
  })

  it('uses only the keyed active Session status workdir', () => {
    expect(
      deriveWorkdirFact(
        status({
          value: {
            sessionId: 'target',
            runtimePresent: true,
            lastStatus: 'idle',
            workdir: '/runtime/exact path ',
          },
        }),
      ),
    ).toEqual({ status: 'available', value: '/runtime/exact path ' })
  })

  it.each([
    ['not_running', 'not_running'],
    ['preparing', 'preparing'],
    ['ended', 'ended'],
    ['failed', 'failed'],
  ] as const)('projects inactive %s without a guessed workdir', (lastStatus, reason) => {
    expect(
      deriveWorkdirFact(
        status({ value: { sessionId: 'target', runtimePresent: false, lastStatus } }),
      ),
    ).toEqual({ status: 'unavailable', reason })
  })

  it('distinguishes loading, offline, deleted and transport errors for workdir', () => {
    expect(deriveWorkdirFact(undefined)).toEqual({ status: 'loading' })
    expect(deriveWorkdirFact(status({ errorCode: 'ComputerOffline', error: 'offline' }))).toEqual({
      status: 'offline',
      message: 'offline',
    })
    expect(deriveWorkdirFact(status({ errorCode: 'ComputerDeleted', error: 'deleted' }))).toEqual({
      status: 'deleted',
      message: 'deleted',
    })
    expect(deriveWorkdirFact(status({ error: 'failed' }))).toEqual({
      status: 'error',
      message: 'failed',
    })
  })

  it('matches resource by exact sessionId and preserves real zero values', () => {
    const entry = health({
      resource: {
        sessions: [sessionResource('other', 999, 9), sessionResource('target', 0, 0)],
      } as ComputerHealthEntry['resource'],
    })
    expect(deriveResourceFact(entry, 'target')).toEqual({
      status: 'available',
      currentBytes: 0,
      processCount: 0,
    })
  })

  it('reports a successful snapshot without the Session as empty instead of zero', () => {
    const entry = health({
      resource: { sessions: [sessionResource('other', 999, 9)] } as ComputerHealthEntry['resource'],
    })
    expect(deriveResourceFact(entry, 'target')).toEqual({ status: 'empty' })
  })

  it('distinguishes loading, offline, deleted and resource errors without old data', () => {
    expect(deriveResourceFact(undefined, 'target')).toEqual({ status: 'loading' })
    expect(
      deriveResourceFact(health({ loading: true, resource: null, fetchedAt: null }), 'target'),
    ).toEqual({ status: 'loading' })
    expect(
      deriveResourceFact(
        health({
          reachability: 'offline',
          resource: null,
          errorCode: 'TransportError',
          error: '电脑离线',
        }),
        'target',
      ),
    ).toEqual({ status: 'offline', message: '电脑离线' })
    expect(
      deriveResourceFact(
        health({ resource: null, errorCode: 'ComputerDeleted', error: 'Computer is deleted' }),
        'target',
      ),
    ).toEqual({ status: 'deleted', message: 'Computer is deleted' })
    expect(
      deriveResourceFact(
        health({ resource: null, errorCode: 'TransportError', error: 'failed' }),
        'target',
      ),
    ).toEqual({ status: 'error', message: 'failed' })
  })

  it('marks an exact last successful resource record stale after refresh failure', () => {
    expect(
      deriveResourceFact(
        health({ reachability: 'offline', errorCode: 'ComputerOffline', error: '电脑离线' }),
        'target',
      ),
    ).toEqual({
      status: 'stale',
      currentBytes: 123,
      processCount: 4,
      fetchedAt: 100,
      message: '电脑离线',
    })
  })
})
