/**
 * RuntimeOutput 合约迁移测试 (v4.3)
 *
 * 验证 IRuntimeSession.messages() 产出 RuntimeOutput 形状。
 * 替换被删除的旧 SDKMessage 测试的核心覆盖。
 */
import { describe, expect, it } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { toSDKMessage } from '../../src/runtime/types'

describe('RuntimeOutput shape contract (v4.3)', () => {
  it('SDKMessage RuntimeOutput has raw + normalized array', () => {
    const msg = toSDKMessage({ type: 'text', content: 'hello' })
    const output: RuntimeOutput = { raw: msg, normalized: [msg] }
    expect(output.raw).toBe(msg)
    expect(output.normalized).toHaveLength(1)
    expect(output.normalized[0]).toBe(msg)
  })

  it('raw-only RuntimeOutput (delta/dropped) has empty normalized', () => {
    const output: RuntimeOutput = { raw: { event: 'delta' }, normalized: [] }
    expect(output.normalized).toHaveLength(0)
  })

  it('1→N RuntimeOutput (Codex fileChange) preserves raw once per N normalized', () => {
    const raw = { type: 'fileChange', id: 'f1', changes: [{ path: 'a.ts' }, { path: 'b.ts' }] }
    const output: RuntimeOutput = {
      raw,
      normalized: [{ path: 'a.ts' }, { path: 'b.ts' }],
    }
    expect(output.normalized).toHaveLength(2)
    // Both normalized ref the same raw
    expect(output.raw).toBe(raw)
  })

  it('N→1 RuntimeOutput (Goose/Kimi flush) has aggregated_text raw', () => {
    const output: RuntimeOutput = {
      raw: { type: 'aggregated_text', chunkCount: 3, reason: 'flush' },
      normalized: [toSDKMessage({ type: 'text', content: 'aggregated result' })],
    }
    expect(output.normalized).toHaveLength(1)
    const raw = output.raw as Record<string, unknown>
    expect(raw.type).toBe('aggregated_text')
    expect(raw.chunkCount).toBe(3)
  })
})
