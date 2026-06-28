/**
 * EventQueue — Push/Pull 桥接器测试
 *
 * 覆盖 push/next/close/error 时序，
 * 特别是 review 发现的 Bug 1: push→next→push 重复消费。
 */

import { describe, expect, it } from 'vitest'
import { EventQueue, type TurnEvent } from '../../../src/runtime/codex/event-queue'

function makeEvent(method: string, data?: Record<string, unknown>): TurnEvent {
  return { method, params: data ?? {} }
}

describe('EventQueue', () => {
  it('delivers pushed items via async iterator', async () => {
    const q = new EventQueue<TurnEvent>()
    q.push(makeEvent('item/completed'))
    q.push(makeEvent('turn/completed'))
    q.close()

    const results: TurnEvent[] = []
    for await (const event of q) {
      results.push(event)
    }
    expect(results).toHaveLength(2)
    expect(results[0]!.method).toBe('item/completed')
    expect(results[1]!.method).toBe('turn/completed')
  })

  it('handles interleaved push and pull (Bug 1 regression)', async () => {
    const q = new EventQueue<TurnEvent>()

    // Start consuming, push while consumer is waiting
    const results: TurnEvent[] = []
    const consumePromise = (async () => {
      for await (const event of q) {
        results.push(event)
      }
    })()

    // Push events with small delays
    await new Promise((r) => setTimeout(r, 5))
    q.push(makeEvent('item/started', { id: '1' }))
    await new Promise((r) => setTimeout(r, 5))
    q.push(makeEvent('item/completed', { id: '2' }))
    await new Promise((r) => setTimeout(r, 5))
    q.close()

    await consumePromise
    expect(results).toHaveLength(2)
    // Bug 1 would cause duplicates here
    expect(results[0]!.method).toBe('item/started')
    expect(results[1]!.method).toBe('item/completed')
  })

  it('allows close before any push (empty queue)', async () => {
    const q = new EventQueue<TurnEvent>()
    q.close()

    const results: TurnEvent[] = []
    for await (const event of q) {
      results.push(event)
    }
    expect(results).toHaveLength(0)
  })

  it('ignores push after close', async () => {
    const q = new EventQueue<TurnEvent>()
    q.push(makeEvent('item/completed'))
    q.close()
    q.push(makeEvent('turn/completed')) // should be ignored

    const results: TurnEvent[] = []
    for await (const event of q) {
      results.push(event)
    }
    expect(results).toHaveLength(1)
  })

  it('propagates error via errorValue', async () => {
    const q = new EventQueue<TurnEvent>()
    const err = new Error('turn failed')
    q.error(err)

    const results: TurnEvent[] = []
    for await (const event of q) {
      results.push(event)
    }
    expect(results).toHaveLength(0)
    expect(q.errorValue).toBe(err)
  })

  it('handles rapid push before consumer starts', async () => {
    const q = new EventQueue<TurnEvent>()
    q.push(makeEvent('a'))
    q.push(makeEvent('b'))
    q.push(makeEvent('c'))
    q.close()

    const results: TurnEvent[] = []
    for await (const event of q) {
      results.push(event)
    }
    expect(results).toHaveLength(3)
  })
})
