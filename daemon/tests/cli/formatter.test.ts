/**
 * CLI 默认输出格式化测试：字段投影 + 时间戳 ISO 8601 归一 + TOON 编码。
 */

import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { encodeOutput, formatTimestamp, pickFields, pickList } from '../../src/cli/formatter'

describe('pickFields', () => {
  it('只保留声明字段：undefined 省略，null 与 epoch ms 原样', () => {
    const row = {
      id: 1,
      name: 'a',
      description: undefined,
      extra: 'x',
      closedAt: null,
      createdAt: 1,
    }
    expect(
      pickFields(row, ['id', 'name', 'description', 'extra', 'closedAt', 'createdAt']),
    ).toEqual({
      id: 1,
      name: 'a',
      extra: 'x',
      closedAt: null,
      createdAt: 1,
    })
  })
})

describe('pickList', () => {
  it('逐项投影', () => {
    expect(
      pickList(
        [
          { id: 1, x: 'a' },
          { id: 2, x: 'b' },
        ],
        ['id'],
      ),
    ).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('非数组 fail-loud，不用空数组掩盖上游缺陷', () => {
    expect(() => pickList(undefined as never, ['id'])).toThrowError(/期望数据行数组/)
  })
})

describe('encodeOutput 时间戳归一', () => {
  it('顶层时间戳字段（number）转 ISO 8601 本地时间+偏移，null 保持 null', () => {
    const decoded = decode(encodeOutput({ createdAt: 1756512345678, closedAt: null })) as Record<
      string,
      unknown
    >
    expect(typeof decoded.createdAt).toBe('string')
    expect(decoded.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
    expect(Math.abs(Date.parse(decoded.createdAt as string) - 1756512345678)).toBeLessThan(1000)
    expect(decoded.closedAt).toBeNull()
  })

  it('递归覆盖数组与嵌套对象（原始输出命令也走同一规则）', () => {
    const decoded = decode(
      encodeOutput({
        items: [
          { id: 1, createdAt: 1756512345678, match: { updatedAt: 1756500000000 } },
          { id: 2, createdAt: 1756512345678 },
        ],
      }),
    ) as { items: Array<{ createdAt?: string; match?: { updatedAt?: string } }> }
    const [first, second] = decoded.items
    expect(first?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(first?.match?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(second?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('非时间戳字段名、字符串时间戳、数组/嵌套数字都原样', () => {
    const decoded = decode(
      encodeOutput({
        id: 7,
        lastEventId: 9,
        agentIds: [1, 2],
        createdAt: '2026-09-22',
        nested: { count: 3 },
      }),
    ) as Record<string, unknown>
    expect(decoded).toEqual({
      id: 7,
      lastEventId: 9,
      agentIds: [1, 2],
      createdAt: '2026-09-22',
      nested: { count: 3 },
    })
  })

  it('不抛异常：NaN/超大时间戳不会让命令崩溃', () => {
    expect(() => encodeOutput({ createdAt: Number.NaN, updatedAt: Number.MAX_VALUE })).not.toThrow()
    expect(() => encodeOutput({ createdAt: Number.NEGATIVE_INFINITY })).not.toThrow()
  })

  it('无时间戳字段时 TOON 编码可无损 decode', () => {
    const value = { items: [{ id: 1, title: '中文标题', tags: ['a', 'b'] }], total: 1 }
    expect(decode(encodeOutput(value))).toEqual(value)
  })

  it('空列表仍保留信封', () => {
    expect(encodeOutput({ items: [] })).toBe('items: []')
  })
})

describe('formatTimestamp', () => {
  it('本地时间 + 显式偏移，秒精度', () => {
    expect(formatTimestamp(1756512345678)).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
    )
  })
})
