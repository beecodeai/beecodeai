import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAcceptanceSessionStopper,
  createAcceptanceTargetLookup,
  createAcceptanceTaskStorageCleaner,
} from '../../src/acceptance-composition.js'
import { computers, modelProviders } from '../../src/db/schema.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const databases: OpenTestDatabase[] = []

afterEach(async () => {
  await Promise.all(databases.splice(0).map((database) => database.cleanup()))
})

describe('acceptance production composition', () => {
  it('reads canonical Computer registration and global provider facts from PostgreSQL', async () => {
    const target = await openTestDatabase('acceptance_composition_lookup')
    databases.push(target)
    const [computer] = await target.database.orm
      .insert(computers)
      .values({
        name: 'Acceptance Computer',
        daemonEndpoint: 'http://127.0.0.1:9876',
        instanceId: 'instance-a',
        platform: 'linux',
        arch: 'x64',
        lastSeenAt: 1234,
        deletedAt: null,
        createdAt: 1000,
        updatedAt: 1234,
      })
      .returning({ id: computers.id })
    const [provider] = await target.database.orm
      .insert(modelProviders)
      .values({ name: 'Acceptance Provider', env: {}, createdAt: 1000, updatedAt: 1000 })
      .returning({ id: modelProviders.id })
    if (!computer || !provider) throw new Error('Fixture insert failed')

    const lookup = createAcceptanceTargetLookup(target.database.orm)

    await expect(lookup.computer(computer.id)).resolves.toEqual({
      id: computer.id,
      daemonEndpoint: 'http://127.0.0.1:9876',
      instanceId: 'instance-a',
      platform: 'linux',
      arch: 'x64',
      lastSeenAt: 1234,
      deletedAt: null,
    })
    await expect(lookup.computer(computer.id + 999)).resolves.toBeNull()
    await expect(lookup.providerExists(provider.id)).resolves.toBe(true)
    await expect(lookup.providerExists(provider.id + 999)).resolves.toBe(false)
  })

  it('adapts the formal daemon task cleanup RPC without retry or fallback', async () => {
    const transient = vi.fn(async () => ({ status: 'cleaned' as const }))
    const cleaner = createAcceptanceTaskStorageCleaner({ transient })
    const signal = new AbortController().signal

    await expect(
      cleaner.cleanupTaskStorage({
        endpoint: 'http://127.0.0.1:9876',
        taskId: 42,
        requestId: 'acceptance-cleanup-1',
        signal,
      }),
    ).resolves.toEqual({ status: 'cleaned' })
    expect(transient).toHaveBeenCalledWith(
      'http://127.0.0.1:9876',
      'task/cleanup',
      { taskId: 42 },
      expect.anything(),
      'acceptance-cleanup-1',
      signal,
    )
  })

  it('adapts the formal daemon Session stop RPC without changing its outcome', async () => {
    const stop = vi.fn(async () => ({ status: 'already_stopped' as const }))
    const stopper = createAcceptanceSessionStopper({ stop })
    const signal = new AbortController().signal

    await expect(
      stopper.stopSession({
        endpoint: 'http://127.0.0.1:9876',
        sessionId: 43,
        reason: 'close',
        requestId: 'acceptance-stop-1',
        signal,
      }),
    ).resolves.toEqual({ status: 'already_stopped' })
    expect(stop).toHaveBeenCalledWith(
      'http://127.0.0.1:9876',
      { sessionId: 43, reason: 'close' },
      'acceptance-stop-1',
      signal,
    )
  })
})
