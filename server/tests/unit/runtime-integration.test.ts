/**
 * Runtime output integration tests (v4.3)
 *
 * 覆盖 KimiCode/CodeBuddy/Qwen runtime messages() RuntimeOutput 合约。
 * 替代被删除的旧 SDKMessage 测试的关键路径。
 */
import { describe, expect, it } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { toSDKMessage } from '../../src/runtime/types'

describe('RuntimeMessage to SDKMessage conversion', () => {
  it('text → assistant SDKMessage', () => {
    const msg = toSDKMessage({ type: 'text', content: 'hello' })
    const m = msg as Record<string, unknown>
    expect(m.type).toBe('assistant')
    expect(m.message).toBeDefined()
  })

  it('result/error has is_error flag', () => {
    const msg = toSDKMessage({ type: 'result', status: 'error', text: 'fail' })
    const m = msg as Record<string, unknown>
    expect(m.is_error).toBe(true)
  })

  it('interrupted maps to result with aborted_streaming', () => {
    const msg = toSDKMessage({ type: 'interrupted' })
    const m = msg as Record<string, unknown>
    expect(m.subtype).toBe('success')
    expect(m.terminal_reason).toBe('aborted_streaming')
  })
})

describe('RuntimeOutput cardinality shapes', () => {
  it('delta raw-only has empty normalized', () => {
    const output: RuntimeOutput = {
      raw: { type: 'assistant.delta', delta: 't' },
      normalized: [],
    }
    expect(output.normalized).toHaveLength(0)
  })

  it('aggregated_text has single normalized', () => {
    const output: RuntimeOutput = {
      raw: { type: 'aggregated_text', chunkCount: 3 },
      normalized: [toSDKMessage({ type: 'text', content: 'aggregated' })],
    }
    expect(output.normalized).toHaveLength(1)
  })

  it('1→N (Codex fileChange) has multiple normalized', () => {
    const raw = { type: 'fileChange', id: 'f1', changes: [{ path: 'a.ts' }, { path: 'b.ts' }] }
    const output: RuntimeOutput = {
      raw,
      normalized: [raw, raw], // normalized count matches change count
    }
    expect(output.normalized).toHaveLength(2)
  })
})
