/**
 * session-buffer PBT — 用 fast-check 验证 SessionStreamBuffer 的属性
 *
 * 被测代码：daemon/src/session/buffer.ts
 *
 * 属性：
 * 1. seq 严格递增
 * 2. 添加 N 个事件 → size = N
 * 3. getAfterSeq 返回严格大于 lastSeq 的事件
 * 4. getAfterSeq(-1) 返回全部事件
 * 5. UUID 索引正确性
 * 6. markCompleted 后 completed=true
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { type BufferEvent, SessionStreamBuffer } from '../../src/session/buffer'

// ─── arbitraries ───────────────────────────────────────────────────────

/** UUID 字符串 */
const uuidArb = fc.uuid()

/** SDK event data（模拟） */
const _sdkEventArb = fc.record<{ uuid?: string }>({
  uuid: fc.option(uuidArb).map((u) => u ?? undefined),
})

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('SessionStreamBuffer — PBT', () => {
  // 属性 1: seq 严格递增
  it('append 返回的 seq 严格递增', () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 1, maxLength: 50 }), (isTerminal) => {
        const buf = new SessionStreamBuffer('s1')
        let lastSeq = -1
        for (const term of isTerminal) {
          const event: BufferEvent = term
            ? { kind: 'terminal', reason: 'closed', sessionId: 's1' }
            : {
                kind: 'sdk',
                data: {
                  type: 'user',
                  message: { role: 'user', content: 'hi' },
                } as unknown as BufferEvent['data'],
              }
          const seq = buf.append(event)
          if (seq <= lastSeq) return false
          lastSeq = seq
        }
        return true
      }),
      { numRuns: 200 },
    )
  })

  // 属性 2: size = 添加次数
  it('size 等于 append 次数', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 100 }), (count) => {
        const buf = new SessionStreamBuffer('s1')
        for (let i = 0; i < count; i++) {
          buf.append({ kind: 'sdk', data: {} as BufferEvent['data'] })
        }
        return buf.size === count
      }),
      { numRuns: 200 },
    )
  })

  // 属性 3: getAfterSeq 只返回 > lastSeq 的事件
  it('getAfterSeq 只返回 seq > lastSeq 的事件', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 5, max: 30 }),
        fc.integer({ min: 0, max: 4 }),
        (count, lastSeq) => {
          const buf = new SessionStreamBuffer('s1')
          for (let i = 0; i < count; i++) {
            buf.append({ kind: 'sdk', data: {} as BufferEvent['data'] })
          }
          const after = buf.getAfterSeq(lastSeq)
          for (const e of after) {
            if (e.seq <= lastSeq) return false
          }
          // 验证数量：应返回 count - (lastSeq + 1) 个
          const expected = Math.max(0, count - (lastSeq + 1))
          return after.length === expected
        },
      ),
      { numRuns: 200 },
    )
  })

  // 属性 4: getAfterSeq(-1) 返回全部事件
  it('getAfterSeq(-1) 返回全部事件', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 30 }), (count) => {
        const buf = new SessionStreamBuffer('s1')
        for (let i = 0; i < count; i++) {
          buf.append({ kind: 'sdk', data: {} as BufferEvent['data'] })
        }
        return buf.getAfterSeq(-1).length === count
      }),
      { numRuns: 200 },
    )
  })

  // 属性 5: UUID 索引正确
  it('sdk event 的 UUID 被正确索引', () => {
    fc.assert(
      fc.property(fc.uuid(), (uuid) => {
        const buf = new SessionStreamBuffer('s1')
        buf.append({
          kind: 'sdk',
          data: {
            uuid,
            type: 'user',
            message: { role: 'user', content: 'hi' },
          } as unknown as BufferEvent['data'],
        })
        const seq = buf.findSeqByUUID(uuid)
        return seq === 0
      }),
      { numRuns: 500 },
    )
  })

  // 属性 6: 不存在的 UUID 返回 -1
  it('不存在的 UUID 返回 -1', () => {
    const buf = new SessionStreamBuffer('s1')
    expect(buf.findSeqByUUID('non-existent')).toBe(-1)
  })

  // 属性 7: markCompleted
  it('markCompleted 后 completed = true', () => {
    const buf = new SessionStreamBuffer('s1')
    expect(buf.completed).toBe(false)
    buf.markCompleted()
    expect(buf.completed).toBe(true)
  })
})
