import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MessageProjector } from '../../src/session/message-projector'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'

function makeStore() {
  const path = join(mkdtempSync(join(tmpdir(), 'message-projector-test-')), 'messages.sqlite')
  const writer = new SessionMessageWriter(191146, path)
  const reader = new SessionMessageReader(191146, path)
  return {
    store: {
      append: writer.append.bind(writer),
      listAfter: reader.listAfter.bind(reader),
      maxSeq: reader.maxSeq.bind(reader),
      close: () => {
        reader.close()
        writer.close()
      },
    },
    path,
  }
}

describe('MessageProjector', () => {
  const stores: Array<ReturnType<typeof makeStore>> = []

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
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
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
    expect(onTurnEnded).toHaveBeenCalledWith({ type: 'TurnEnded', outcome: 'completed' })
    expect(projector.observedThrough).toBe(3)
  })

  it('dispatches job activity to its effect without broadcasting it to the client', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const committed = fixture.store.append(
      {
        runtimeType: 'deepseekharness',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'JobActivityChanged', active: true }),
      },
      [],
    )
    const broadcast = vi.fn()
    const onJobActivity = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast,
        onRawActivity: vi.fn(),
        onTurnEnded: vi.fn(),
        onTerminal: vi.fn(),
        onJobActivity,
      },
    })

    projector.projectThrough(committed.committedThrough)
    expect(onJobActivity).toHaveBeenCalledWith({ type: 'JobActivityChanged', active: true })
    expect(broadcast).not.toHaveBeenCalled()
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
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed', futureField: true }),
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

  it('does not validate a watermark against a separately read maximum', () => {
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

    expect(() => projector.projectThrough(1)).not.toThrow()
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
          type: 'SessionTerminated',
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
          contentType: 'SessionTerminated',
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

  it('projects TurnStarted and keeps the turn-id pairing visible', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const committed = fixture.store.append(
      {
        runtimeType: 'deepseekharness',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }),
      },
      [],
    )
    const onTurnStarted = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast: vi.fn(),
        onRawActivity: vi.fn(),
        onTurnStarted,
        onTurnEnded: vi.fn(),
        onTerminal: vi.fn(),
      },
    })

    projector.projectThrough(committed.committedThrough)

    expect(onTurnStarted).toHaveBeenCalledWith({ type: 'TurnStarted', turnId: 1 })
  })

  it('routes subagent activity to its own effect instead of the terminal fallback', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const committed = fixture.store.append(
      {
        runtimeType: 'deepseekharness',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'SubagentActivityChanged', active: true }),
      },
      [],
    )
    const onSubagentActivity = vi.fn()
    const onTerminal = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast: vi.fn(),
        onRawActivity: vi.fn(),
        onTurnStarted: vi.fn(),
        onTurnEnded: vi.fn(),
        onTerminal,
        onSubagentActivity,
      },
    })

    projector.projectThrough(committed.committedThrough)

    expect(onSubagentActivity).toHaveBeenCalledWith({
      type: 'SubagentActivityChanged',
      active: true,
    })
    expect(onTerminal).not.toHaveBeenCalled()
  })

  it('fails closed on an unknown control fact type', () => {
    const fixture = makeStore()
    stores.push(fixture)
    const committed = fixture.store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'SomethingElse', detail: 1 }),
      },
      [],
    )
    const onTerminal = vi.fn()
    const projector = new MessageProjector({
      store: fixture.store,
      effects: {
        broadcast: vi.fn(),
        onRawActivity: vi.fn(),
        onTurnStarted: vi.fn(),
        onTurnEnded: vi.fn(),
        onTerminal,
      },
    })

    expect(() => projector.projectThrough(committed.committedThrough)).toThrow()
    expect(onTerminal).not.toHaveBeenCalled()
    expect(projector.observedThrough).toBe(0)
  })
})
