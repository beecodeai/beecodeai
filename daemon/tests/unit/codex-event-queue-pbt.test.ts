/**
 * codex-event-queue PBT — 用 fast-check 验证 EventQueue（Push/Pull 桥接器）的属性
 *
 * 被测代码：daemon/src/runtime/codex/event-queue.ts
 *
 * 注意：fast-check 的异步属性支持有限，这里验证同步可达的属性。
 *
 * 属性：
 * 1. 无数据丢失：push N 个 → drain N 个（相同顺序）
 * 2. close 后 push 无效
 * 3. 空队列 close 后 next 返回 done
 * 4. push + waiting → 直接交付
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { EventQueue, type TurnEvent } from '../../src/runtime/codex/event-queue'

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('EventQueue — PBT', () => {
  // 属性 1: push N → drain N（同序）
  it('push N 个后 close，drain 得到 N 个同序 items', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 1, maxLength: 30 }),
        async (values) => {
          const q = new EventQueue<TurnEvent>()
          for (const v of values) {
            q.push({ method: String(v), params: {} })
          }
          q.close()

          const result: TurnEvent[] = []
          for await (const item of q) {
            result.push(item)
          }

          if (result.length !== values.length) return false
          for (let i = 0; i < values.length; i++) {
            if (result[i].method !== String(values[i])) return false
          }
          return true
        },
      ),
      { numRuns: 100 },
    )
  })

  // 属性 2: close 后 push 无效
  it('close 后 push 的 item 不出现在 drain 中', async () => {
    const q = new EventQueue<TurnEvent>()
    q.push({ method: 'a', params: {} })
    q.close()
    q.push({ method: 'b', params: {} })

    const result: TurnEvent[] = []
    for await (const item of q) {
      result.push(item)
    }
    expect(result).toHaveLength(1)
    expect(result[0].method).toBe('a')
  })

  // 属性 3: 空队列 close 后 next() → done:true
  it('空队列 close 后 next() 返回 done:true', async () => {
    const q = new EventQueue<TurnEvent>()
    q.close()
    const r = await q.next()
    expect(r.done).toBe(true)
  })

  // 属性 4: push → waiting → 直接交付
  it('push 在有等待者时直接交付', async () => {
    const q = new EventQueue<TurnEvent>()
    // 先发起 next 创建等待者
    const p = q.next()
    // push 直接交付
    q.push({ method: 'direct', params: {} })
    const r = await p
    expect(r.done).toBe(false)
    expect((r.value as TurnEvent).method).toBe('direct')
  })
})
