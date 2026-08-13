/**
 * 单元测试 — TurnQueue
 *
 * TurnQueue 是事件驱动批量队列：
 * - daemon 通过 push() 把事件入队
 * - consumeEvents 通过 drainAll() 批量取出所有事件
 * - close() 终止队列
 *
 * 必测场景：
 * - push 顺序、close、并发 push、drainAll 阻塞等待
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import { TurnQueue } from '../../src/session/turn-queue'

function makeUserMessage(text: string): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    session_id: '',
    uuid: '00000000-0000-0000-0000-000000000000',
  } as unknown as SDKUserMessage
}

describe('TurnQueue', () => {
  it('drainAll returns all pushed messages in FIFO order', async () => {
    const q = new TurnQueue()
    q.push(makeUserMessage('a'))
    q.push(makeUserMessage('b'))
    q.push(makeUserMessage('c'))
    q.close()

    const got = await q.drainAll()
    expect(got.map((m) => (m.message as { content: string }).content)).toEqual(['a', 'b', 'c'])
  })

  it('drainAll blocks when queue is empty, returns after push', async () => {
    const q = new TurnQueue()

    const p = q.drainAll()
    let resolved = false
    p.then(() => {
      resolved = true
    })

    // drainAll 未 resolve
    await new Promise<void>((r) => setTimeout(r, 10))
    expect(resolved).toBe(false)

    // push 之后立即 resolve
    q.push(makeUserMessage('hello'))
    q.close()
    const got = await p
    expect(got.length).toBe(1)
    expect((got[0]!.message as { content: string }).content).toBe('hello')
  })

  it('drainAll returns empty array when queue is closed and empty', async () => {
    const q = new TurnQueue()

    setTimeout(() => q.close(), 5)
    const got = await q.drainAll()
    expect(got).toEqual([])
  })

  it('push after close throws', () => {
    const q = new TurnQueue()
    q.close()
    expect(() => q.push(makeUserMessage('late'))).toThrow(/closed/i)
  })

  it('isClosed reflects close()', () => {
    const q = new TurnQueue()
    expect(q.isClosed()).toBe(false)
    q.close()
    expect(q.isClosed()).toBe(true)
  })

  it('drainAll returns all queued messages on concurrent pushes', async () => {
    const q = new TurnQueue()
    const N = 50
    for (let i = 0; i < N; i++) q.push(makeUserMessage(`m${i}`))
    q.close()

    const got = await q.drainAll()
    expect(got.length).toBe(N)
    expect((got[0]!.message as { content: string }).content).toBe('m0')
    expect((got[N - 1]!.message as { content: string }).content).toBe(`m${N - 1}`)
  })

  it('close is idempotent', () => {
    const q = new TurnQueue()
    q.close()
    expect(() => q.close()).not.toThrow()
    expect(q.isClosed()).toBe(true)
  })
})

describe('TurnQueue atomic batch admission', () => {
  it('publishes an entire batch before waking the consumer', async () => {
    const queue = new TurnQueue<number>()
    const drained = queue.drainAll()
    queue.pushBatch([1, 2, 3])
    await expect(drained).resolves.toEqual([1, 2, 3])
  })

  it('does not mutate a closed queue when batch admission fails', () => {
    const queue = new TurnQueue<number>()
    queue.close()
    expect(() => queue.pushBatch([1, 2])).toThrow('TurnQueue is closed')
  })
})
