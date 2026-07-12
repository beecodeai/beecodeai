/**
 * OpenCode V2 converter 单元测试
 *
 * 覆盖 session.next.step.failed 返回正确的 error result + sessionDead + errorMessage。
 */

import { describe, expect, it } from 'vitest'
import { convertV2Event, parseV2SSEEvent } from '../../src/runtime/opencode/converter-v2'

describe('convertV2Event — session.next.step.failed', () => {
  it('step.failed with error message → error result + sessionDead + errorMessage', () => {
    // 模拟 SSE 事件结构：type + data（JSON 字符串或对象）
    // 注意：converter 检查 error.message（直接在 error 对象上），不是 error.data.message
    const raw = {
      type: 'session.next.step.failed',
      data: {
        sessionID: 'ses_test',
        error: {
          name: 'RateLimitError',
          message: '429 Too Many Requests',
        },
      },
    }

    const parsed = parseV2SSEEvent(raw)
    expect(parsed).not.toBeNull()
    const result = convertV2Event(parsed!)

    // Should produce error result
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toEqual({
      type: 'result',
      status: 'error',
      text: '429 Too Many Requests',
    })

    // Should produce error result（不再 markDead，改为可恢复）
    expect(result.sessionDead).toBe(false)
    expect(result.turnEnded).toBe(true)

    // errorMessage should match the real error
    expect(result.errorMessage).toBe('429 Too Many Requests')
  })

  it('step.failed with error name only → error result uses name', () => {
    const raw = {
      type: 'session.next.step.failed',
      data: {
        sessionID: 'ses_test',
        error: {
          name: 'ConnectionError',
        },
      },
    }

    const parsed = parseV2SSEEvent(raw)
    expect(parsed).not.toBeNull()
    const result = convertV2Event(parsed!)

    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toEqual({
      type: 'result',
      status: 'error',
      text: 'ConnectionError',
    })
    expect(result.sessionDead).toBe(false)
    expect(result.turnEnded).toBe(true)
    expect(result.errorMessage).toBe('ConnectionError')
  })

  it('step.failed without error → default error message', () => {
    const raw = {
      type: 'session.next.step.failed',
      data: {
        sessionID: 'ses_test',
      },
    }

    const parsed = parseV2SSEEvent(raw)
    expect(parsed).not.toBeNull()
    const result = convertV2Event(parsed!)

    expect(result.messages).toHaveLength(1)
    expect(result.messages[0]).toEqual({
      type: 'result',
      status: 'error',
      text: 'Step failed',
    })
    expect(result.sessionDead).toBe(false)
    expect(result.turnEnded).toBe(true)
    expect(result.errorMessage).toBe('Step failed')
  })

  it('step.failed: turnEnded=true, sessionDead=false', () => {
    const raw = {
      type: 'session.next.step.failed',
      data: {
        sessionID: 'ses_test',
        error: { name: 'Error', data: { message: 'boom' } },
      },
    }

    const parsed = parseV2SSEEvent(raw)
    expect(parsed).not.toBeNull()
    const result = convertV2Event(parsed!)
    expect(result.turnEnded).toBe(true)
    expect(result.sessionDead).toBe(false)
  })
})
