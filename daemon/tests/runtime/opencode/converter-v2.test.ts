/**
 * converter-v2.ts 单元测试 — convertV2Event / parseV2SSEEvent
 *
 * 覆盖：
 * - step.ended(finish) 判定：tool-calls → 不结束，其余 → 结束
 * - step.failed → 可恢复（不 dead）
 * - retried → 不产消息、不改变生命周期
 * - 完整多步序列：只终步 turnEnded
 * - 未识别 finish → 保守兜底终步 + warn
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  convertV2Event,
  parseV2SSEEvent,
  type V2ParsedEvent,
} from '../../../src/runtime/opencode/converter-v2'

// ─── helpers ──────────────────────────────────────────────────

/** 构造 step.ended 事件 */
function stepEndedEvent(finish?: string): V2ParsedEvent {
  const data: Record<string, unknown> = {
    timestamp: Date.now(),
    sessionID: 'ses_test',
    assistantMessageID: 'msg_1',
    cost: 0,
    tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  if (finish !== undefined) {
    data.finish = finish
  }
  return { type: 'session.next.step.ended', data }
}

/** 构造 step.failed 事件 */
function stepFailedEvent(errorMsg?: string): V2ParsedEvent {
  const data: Record<string, unknown> = {
    timestamp: Date.now(),
    sessionID: 'ses_test',
    assistantMessageID: 'msg_1',
    cost: 0,
    tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  if (errorMsg) {
    data.error = { message: errorMsg }
  }
  return { type: 'session.next.step.failed', data }
}

/** 构造 retried 事件 */
function retriedEvent(): V2ParsedEvent {
  return {
    type: 'session.next.retried',
    data: { attempt: 1, error: { message: 'timeout' } },
  }
}

// ─── parseV2SSEEvent ──────────────────────────────────────────

describe('parseV2SSEEvent', () => {
  it('解析 raw.type + raw.data(string) → V2ParsedEvent', () => {
    const raw = {
      type: 'session.next.step.ended',
      data: JSON.stringify({ finish: 'stop', sessionID: 's1' }),
    }
    const result = parseV2SSEEvent(raw)
    expect(result).not.toBeNull()
    expect(result!.type).toBe('session.next.step.ended')
    expect(result!.data?.finish).toBe('stop')
    expect(result!.data?.sessionID).toBe('s1')
  })

  it('raw.data 已是对象 → 直接使用', () => {
    const raw = {
      type: 'session.next.text.ended',
      data: { text: 'hello' },
    }
    const result = parseV2SSEEvent(raw)
    expect(result).not.toBeNull()
    expect(result!.data?.text).toBe('hello')
  })

  it('无 type 无 data → null', () => {
    expect(parseV2SSEEvent({})).toBeNull()
    expect(parseV2SSEEvent(null)).toBeNull()
    expect(parseV2SSEEvent(undefined)).toBeNull()
    expect(parseV2SSEEvent('string')).toBeNull()
  })

  it('data JSON 解析失败 → null', () => {
    const raw = { type: 'x', data: 'not valid json{' }
    expect(parseV2SSEEvent(raw)).toBeNull()
  })

  it('raw.event 作为 type 回退', () => {
    const raw = { event: 'session.next.step.ended', data: '{}' }
    const result = parseV2SSEEvent(raw)
    expect(result).not.toBeNull()
    expect(result!.type).toBe('session.next.step.ended')
  })
})

// ─── convertV2Event — step.ended finish 判定 ──────────────────

describe('convertV2Event — step.ended finish 判定', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it("finish='tool-calls' → 中间步：turnEnded=false，不产 result", () => {
    const result = convertV2Event(stepEndedEvent('tool-calls'))
    expect(result.turnEnded).toBe(false)
    expect(result.sessionDead).toBe(false)
    expect(result.messages).toHaveLength(0)
  })

  it("finish='stop' → 终步：turnEnded=true + result message", () => {
    const result = convertV2Event(stepEndedEvent('stop'))
    expect(result.turnEnded).toBe(true)
    expect(result.sessionDead).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].type).toBe('result')
    expect(result.messages[0].status).toBe('success')
  })

  it("finish='length' → 终步", () => {
    const result = convertV2Event(stepEndedEvent('length'))
    expect(result.turnEnded).toBe(true)
    expect(result.messages[0].type).toBe('result')
  })

  it("finish='content-filter' → 终步", () => {
    const result = convertV2Event(stepEndedEvent('content-filter'))
    expect(result.turnEnded).toBe(true)
    expect(result.messages[0].type).toBe('result')
  })

  it("finish='error' → 终步，status=error", () => {
    const result = convertV2Event(stepEndedEvent('error'))
    expect(result.turnEnded).toBe(true)
    expect(result.sessionDead).toBe(false)
    expect(result.messages[0].type).toBe('result')
    expect(result.messages[0].status).toBe('error')
    expect(result.messages[0].text).toBeTruthy()
  })
})

// ─── convertV2Event — finish 兜底 ─────────────────────────────

describe('convertV2Event — finish 兜底', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('未识别 finish → 保守兜底终步 + console.warn', () => {
    const result = convertV2Event(stepEndedEvent('unknown_value'))
    expect(result.turnEnded).toBe(true)
    expect(result.messages[0].type).toBe('result')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('unknown_value'))
  })

  it('finish 缺失 → 保守兜底终步 + console.warn', () => {
    const result = convertV2Event(stepEndedEvent(undefined))
    expect(result.turnEnded).toBe(true)
    expect(result.messages[0].type).toBe('result')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('missing'))
  })
})

// ─── convertV2Event — step.failed ─────────────────────────────

describe('convertV2Event — step.failed', () => {
  it('step.failed → turnEnded=true, sessionDead=false（可恢复）', () => {
    const result = convertV2Event(stepFailedEvent('API error'))
    expect(result.turnEnded).toBe(true)
    expect(result.sessionDead).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].type).toBe('result')
    expect(result.messages[0].status).toBe('error')
  })

  it('step.failed 无 error 信息 → 默认 error text', () => {
    const result = convertV2Event(stepFailedEvent())
    expect(result.turnEnded).toBe(true)
    expect(result.sessionDead).toBe(false)
    expect(result.messages[0].type).toBe('result')
    expect(result.messages[0].status).toBe('error')
    expect(result.messages[0].text).toBeTruthy()
  })
})

// ─── convertV2Event — retried ─────────────────────────────────

describe('convertV2Event — retried', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('retried → 不产消息、不标记 turnEnded、不标记 sessionDead', () => {
    const result = convertV2Event(retriedEvent())
    expect(result.messages).toHaveLength(0)
    expect(result.turnEnded).toBe(false)
    expect(result.sessionDead).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('retried'))
  })
})

// ─── convertV2Event — 完整多步序列 ───────────────────────────

describe('convertV2Event — 完整多步序列', () => {
  it('多步 turn: tool-calls 步不结束，stop 步才结束', () => {
    // Step 1: 中间步（要调工具）
    const r1 = convertV2Event(stepEndedEvent('tool-calls'))
    expect(r1.turnEnded).toBe(false)
    expect(r1.messages).toHaveLength(0)

    // Step 2: 终步（模型完成）
    const r2 = convertV2Event(stepEndedEvent('stop'))
    expect(r2.turnEnded).toBe(true)
    expect(r2.messages).toHaveLength(1)
    expect(r2.messages[0].type).toBe('result')
  })

  it('单步 turn: stop 直接结束', () => {
    const result = convertV2Event(stepEndedEvent('stop'))
    expect(result.turnEnded).toBe(true)
    expect(result.messages).toHaveLength(1)
  })
})

// ─── convertV2Event — 其他事件不变 ───────────────────────────

describe('convertV2Event — 其他事件不变', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('text.ended → 产 text 消息，不改变生命周期', () => {
    const result = convertV2Event({
      type: 'session.next.text.ended',
      data: { text: 'hello' },
    })
    expect(result.turnEnded).toBe(false)
    expect(result.sessionDead).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].type).toBe('text')
  })

  it('tool.called → 产 tool_use 消息', () => {
    const result = convertV2Event({
      type: 'session.next.tool.called',
      data: { callID: 'call_1', tool: 'read', input: { path: '/x' } },
    })
    expect(result.turnEnded).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].type).toBe('tool_use')
  })

  it('tool.success → 产 tool_result 消息', () => {
    const result = convertV2Event({
      type: 'session.next.tool.success',
      data: { callID: 'call_1', content: [{ type: 'text', text: 'result' }] },
    })
    expect(result.turnEnded).toBe(false)
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].type).toBe('tool_result')
  })

  it('未知事件类型 → 返回 empty + console.warn', () => {
    const result = convertV2Event({ type: 'some.unknown.event' })
    expect(result.messages).toHaveLength(0)
    expect(result.turnEnded).toBe(false)
    expect(result.sessionDead).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[converter-v2] unknown event type: "some.unknown.event"'),
      expect.any(String),
    )
  })

  it('无 type → 返回 empty（无 warn）', () => {
    const result = convertV2Event({})
    expect(result.messages).toHaveLength(0)
    expect(result.turnEnded).toBe(false)
    expect(result.sessionDead).toBe(false)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
