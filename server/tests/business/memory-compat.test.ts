import { describe, expect, it } from 'vitest'
import { memoryRecordInputSchema } from '../../src/memory-routes.js'

const BASE = { eventId: 1, content: '内容', sourceText: '原话', background: '背景' }

describe('memory/record 入站字段兼容', () => {
  it('接受当前字段 exposition', () => {
    const parsed = memoryRecordInputSchema.parse({ ...BASE, exposition: '理论内涵' })
    expect(parsed.exposition).toBe('理论内涵')
  })
  it('兼容旧 daemon CLI 的 rationale，映射为 exposition', () => {
    const parsed = memoryRecordInputSchema.parse({ ...BASE, rationale: '旧的道理' })
    expect(parsed.exposition).toBe('旧的道理')
  })
  it('exposition 与 rationale 都缺失时非法', () => {
    expect(memoryRecordInputSchema.safeParse(BASE).success).toBe(false)
  })
})
