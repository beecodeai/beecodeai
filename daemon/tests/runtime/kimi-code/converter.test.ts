/**
 * Kimi Code converter 单元测试
 *
 * 字段名依据 @moonshot-ai/protocol/src/events.ts（glm52 核实）：
 *   delta: { delta, turnId }  tool.call.started: { toolCallId, name, args }
 *   tool.result: { toolCallId, output, isError? }
 */
import { describe, expect, it } from 'vitest'

import {
  convertEvent,
  getDeltaText,
  getDeltaTurnId,
} from '../../../src/runtime/kimi-code/converter'
import { toSDKMessage } from '../../../src/runtime/types'

// ─── tool.call.started ────────────────────────────────────────────────

describe('convertEvent tool.call.started', () => {
  it('produces tool_use', () => {
    const msgs = convertEvent({
      type: 'tool.call.started',
      toolCallId: 'tc_abc123',
      name: 'Bash',
      args: { command: 'ls -la' },
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({
      type: 'tool_use',
      id: 'tc_abc123',
      name: 'Bash',
      input: { command: 'ls -la' },
    })
  })

  it('handles missing toolCallId', () => {
    const msgs = convertEvent({ type: 'tool.call.started', name: 'Read' })
    expect(msgs).toHaveLength(1)
    expect(msgs[0].id).toBe('kimi_tu_unknown')
  })

  it('handles string args', () => {
    const msgs = convertEvent({
      type: 'tool.call.started',
      toolCallId: 'tc_1',
      name: 'Write',
      args: '{"file_path":"/tmp/test.txt"}',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'tool_use',
      id: 'tc_1',
      name: 'Write',
    })
  })

  it('produces valid SDKMessage', () => {
    const msgs = convertEvent({
      type: 'tool.call.started',
      toolCallId: 'tc_1',
      name: 'Write',
      args: { file_path: '/tmp/test.txt' },
    })
    const sdk = toSDKMessage(msgs[0])
    expect(sdk.type).toBe('assistant')
  })
})

// ─── tool.result ──────────────────────────────────────────────────────

describe('convertEvent tool.result', () => {
  it('produces tool_result (success)', () => {
    const msgs = convertEvent({
      type: 'tool.result',
      toolCallId: 'tc_1',
      output: 'stdout output',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'tc_1',
      content: 'stdout output',
    })
  })

  it('produces tool_result (error)', () => {
    const msgs = convertEvent({
      type: 'tool.result',
      toolCallId: 'tc_1',
      output: 'command not found',
      isError: true,
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0].is_error).toBe(true)
  })

  it('handles object output', () => {
    const msgs = convertEvent({
      type: 'tool.result',
      toolCallId: 'tc_1',
      output: { status: 'ok' },
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toBe('{"status":"ok"}')
  })
})

// ─── subagent ─────────────────────────────────────────────────────────

describe('convertEvent subagent', () => {
  it('subagent.spawned → tool_use(Agent)', () => {
    const msgs = convertEvent({
      type: 'subagent.spawned',
      subagentId: 'agent-001',
      subagentName: 'code-reviewer',
      description: 'Review auth.ts',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'tool_use',
      id: 'kimi_agent_agent-001',
      name: 'Agent',
      input: { prompt: 'Review auth.ts', agent: 'code-reviewer' },
    })
  })

  it('subagent.completed → system', () => {
    const msgs = convertEvent({
      type: 'subagent.completed',
      subagentId: 'agent-001',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'subagent',
      data: { subagentId: 'agent-001', status: 'completed' },
    })
  })

  it('subagent.failed → system', () => {
    const msgs = convertEvent({
      type: 'subagent.failed',
      subagentId: 'agent-001',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'subagent',
      data: { subagentId: 'agent-001', status: 'failed' },
    })
  })
})

// ─── turn lifecycle ───────────────────────────────────────────────────

describe('convertEvent turn lifecycle', () => {
  it('turn.started → system init', () => {
    const msgs = convertEvent({
      type: 'turn.started',
      turnId: 1,
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'system',
      subtype: 'init',
      data: { turnId: 1 },
    })
  })

  it('turn.ended → empty (session 层处理)', () => {
    const msgs = convertEvent({ type: 'turn.ended' })
    expect(msgs).toHaveLength(0)
  })

  it('turn.step.interrupted → interrupted', () => {
    const msgs = convertEvent({ type: 'turn.step.interrupted' })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toEqual({ type: 'interrupted' })
  })
})

// ─── error ────────────────────────────────────────────────────────────

describe('convertEvent error', () => {
  it('produces result(error)', () => {
    const msgs = convertEvent({
      type: 'error',
      message: 'API rate limit exceeded',
    })
    expect(msgs).toHaveLength(1)
    expect(msgs[0]).toMatchObject({
      type: 'result',
      status: 'error',
      text: 'API rate limit exceeded',
    })
  })

  it('handles missing message', () => {
    const msgs = convertEvent({ type: 'error' })
    expect(msgs[0].text).toBe('Unknown error')
  })
})

// ─── delta（不产出，由 session 层累积）─────────────────────────────

describe('convertEvent delta', () => {
  it('assistant.delta → empty', () => {
    const msgs = convertEvent({ type: 'assistant.delta', delta: 'Hello' })
    expect(msgs).toHaveLength(0)
  })

  it('thinking.delta → empty', () => {
    const msgs = convertEvent({ type: 'thinking.delta', delta: 'Hmm...' })
    expect(msgs).toHaveLength(0)
  })
})

// ─── unknown event → empty (降级不崩) ──────────────────────────────

describe('convertEvent unknown', () => {
  it('compaction events → empty', () => {
    expect(convertEvent({ type: 'compaction.started' })).toHaveLength(0)
  })

  it('background.task → empty', () => {
    expect(convertEvent({ type: 'background.task.started' })).toHaveLength(0)
  })

  it('unknown → empty', () => {
    expect(convertEvent({ type: 'some.future.event' })).toHaveLength(0)
  })

  it('missing type → empty', () => {
    const msgs = convertEvent({ type: '' } as unknown as Parameters<typeof convertEvent>[0])
    expect(msgs).toHaveLength(0)
  })
})

// ─── delta helpers ────────────────────────────────────────────────────

describe('getDeltaText', () => {
  it('extracts delta from event', () => {
    expect(getDeltaText({ type: 'assistant.delta', delta: 'Hello world' })).toBe('Hello world')
  })

  it('returns empty for missing delta field', () => {
    expect(getDeltaText({ type: 'assistant.delta' })).toBe('')
  })
})

describe('getDeltaTurnId', () => {
  it('extracts turnId from delta event', () => {
    expect(getDeltaTurnId({ type: 'assistant.delta', turnId: 42 })).toBe(42)
  })

  it('returns 0 for missing turnId', () => {
    expect(getDeltaTurnId({ type: 'assistant.delta' })).toBe(0)
  })
})

// ─── schema 验证：产出的 SDKMessage 是合法格式 ─────────────────────

describe('SDKMessage schema validation', () => {
  it('all converter outputs produce valid SDKMessage types', () => {
    const events = [
      { type: 'tool.call.started', toolCallId: 't1', name: 'Bash', args: { command: 'ls' } },
      { type: 'tool.result', toolCallId: 't1', output: 'ok' },
      { type: 'subagent.spawned', subagentId: 'a1', subagentName: 'test', description: 'do' },
      { type: 'subagent.completed', subagentId: 'a1' },
      { type: 'subagent.failed', subagentId: 'a1' },
      { type: 'turn.started', turnId: 1 },
      { type: 'turn.step.interrupted' },
      { type: 'error', message: 'e1' },
    ]

    for (const evt of events) {
      const rms = convertEvent(evt)
      for (const rm of rms) {
        const sdk = toSDKMessage(rm)
        expect(sdk.type).toBeTruthy()
        expect(['assistant', 'user', 'result', 'system']).toContain(sdk.type)
      }
    }
  })
})
