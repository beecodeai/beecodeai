import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageProjector } from '../../src/session/message-projector'
import { SessionSqliteStore } from '../../src/session/message-store/sqlite-store'

function makeStore(): { store: SessionSqliteStore; path: string } {
  const path = join(mkdtempSync(join(tmpdir(), 'message-projector-test-')), 'messages.sqlite')
  return { store: new SessionSqliteStore('session-1', path), path }
}

describe('MessageProjector', () => {
  const stores: Array<{ store: SessionSqliteStore; path: string }> = []

  afterEach(() => {
    for (const { store, path } of stores.splice(0)) {
      store.close()
      rmSync(path, { force: true })
    }
  })

  it('projects a committed interval once, including raw activity and control facts', () => {
    const fixture = makeStore()
    stores.push(fixture)
    fixture.store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'delta_chunk',
        refSeq: null,
        content: JSON.stringify({ delta: 'thinking' }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ type: 'assistant', text: 'hello' }),
        },
      ],
    )
    const committed = fixture.store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed' }),
      },
      [],
    )
    const broadcast = vi.fn()
    const onRawActivity = vi.fn()
    const onTurnEnded = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: { broadcast, onRawActivity, onTurnEnded, onTerminal: vi.fn() },
    })

    projector.projectThrough(committed.committedThrough)
    projector.projectThrough(committed.committedThrough)

    expect(onRawActivity.mock.calls.map(([row]) => row.seq)).toEqual([1])
    expect(broadcast.mock.calls.map(([row]) => row.seq)).toEqual([2])
    expect(onTurnEnded).toHaveBeenCalledWith({ type: 'turn-ended', outcome: 'completed' })
    expect(projector.observedThrough).toBe(3)
  })

  it('fails closed on an illegal control fact without advancing its watermark', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const committed = fixture.store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'turn-ended', outcome: 'completed', futureField: true }),
      },
      [],
    )
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast: vi.fn(),
        onRawActivity: vi.fn(),
        onTurnEnded: vi.fn(),
        onTerminal: vi.fn(),
      },
    })

    expect(() => projector.projectThrough(committed.committedThrough)).toThrow()
    expect(projector.observedThrough).toBe(0)
  })

  it('rejects a watermark beyond the durable store maximum', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast: vi.fn(),
        onRawActivity: vi.fn(),
        onTurnEnded: vi.fn(),
        onTerminal: vi.fn(),
      },
    })

    expect(() => projector.projectThrough(1)).toThrow('exceeds store maxSeq')
    expect(projector.observedThrough).toBe(0)
  })

  it('projects a terminal wire from its control-fact source without exposing the raw cause', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const cause = { name: 'Error', message: 'boom', stack: 'private stack' }
    const committed = fixture.store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({
          type: 'session-terminal',
          reason: 'dead',
          code: 'RUNTIME_DEAD',
          message: 'runtime exited',
          cause,
        }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'session_terminated',
          refSeq: null,
          content: JSON.stringify({
            reason: 'dead',
            code: 'RUNTIME_DEAD',
            message: 'runtime exited',
          }),
        },
      ],
    )
    const broadcast = vi.fn()
    const onTerminal = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: { broadcast, onRawActivity: vi.fn(), onTurnEnded: vi.fn(), onTerminal },
    })

    projector.projectThrough(committed.committedThrough)
    projector.projectThrough(committed.committedThrough)

    const rows = fixture.store.listAfter(0, committed.committedThrough)
    expect(rows[1]).toMatchObject({ kind: 'normalized', refSeq: rows[0]?.seq })
    expect(broadcast).toHaveBeenCalledOnce()
    expect(broadcast.mock.calls[0]?.[0].content).not.toHaveProperty('cause')
    expect(onTerminal).toHaveBeenCalledWith(expect.objectContaining({ cause }))
  })
})
