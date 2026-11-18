/**
 * sink-factory 无 store 兜底路径：仍按 raw control fact 识别运行时信号。
 *
 * store 是 history / realtime 同源的基础设施；正常生产会话永远有 store。
 * 无 store 时 TurnStarted 只推进内存状态、InputConsumed 直接转给 registry
 * （driver 据此提交水位）、ContinuationRequested 忽略，其余输出明确报错拒绝。
 */

import { describe, expect, it, vi } from 'vitest'
import type { RuntimeOutput } from '../../src/runtime/interface'
import { type BufferSinkCleanup, createBufferSink } from '../../src/session/sink-factory'
import type { SessionEntry } from '../../src/session/types'

function makeEntry(): SessionEntry {
  return {
    sessionId: 43439,
    agentId: 80,
    taskId: 43439,
    runtimeType: 'deepseekharness',
    session: null as never,
    turnQueue: { isClosed: () => false, push: vi.fn() } as never,
    buffer: { broadcast: vi.fn(), markCompleted: vi.fn() } as never,
    status: 'idle',
    turnActive: false,
    subagentActive: false,
    jobActive: false,
    lastActiveAt: Date.now(),
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
  }
}

function makeCleanup(): BufferSinkCleanup {
  return {
    entries: new Map<string, SessionEntry>(),
    buffers: { remove: vi.fn() },
    clearIdleTimer: vi.fn(),
    scheduleIdleTimer: vi.fn(),
    onInputConsumed: vi.fn(),
    onStatusChange: vi.fn(),
  }
}

const turnStarted: RuntimeOutput = {
  raw: { type: 'TurnStarted' },
  normalized: [],
  rawContentType: 'control_fact',
}

const inputConsumed: RuntimeOutput = {
  raw: { type: 'InputConsumed', inputId: 'evt:42' },
  normalized: [],
  rawContentType: 'control_fact',
}

const continuationRequested: RuntimeOutput = {
  raw: { type: 'ContinuationRequested', text: 'continue' },
  normalized: [],
  rawContentType: 'control_fact',
}

describe('createBufferSink without a store', () => {
  it('advances turn state on TurnStarted without persisting rows', () => {
    const entry = makeEntry()
    const cleanup = makeCleanup()
    const sink = createBufferSink(entry, cleanup)

    sink.onRuntimeOutput(turnStarted)

    expect(entry.status).toBe('turn-running')
    expect(entry.lastTurnAt).toBeDefined()
    expect(cleanup.onStatusChange).toHaveBeenCalledWith(43439, 'turn-running')
  })

  it('forwards InputConsumed to the registry instead of dropping it', () => {
    const entry = makeEntry()
    const cleanup = makeCleanup()
    const sink = createBufferSink(entry, cleanup)

    sink.onRuntimeOutput(inputConsumed)

    expect(cleanup.onInputConsumed).toHaveBeenCalledWith(43439, 'evt:42')
  })

  it('ignores ContinuationRequested and rejects unrelated outputs', () => {
    const entry = makeEntry()
    const cleanup = makeCleanup()
    const sink = createBufferSink(entry, cleanup)
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    sink.onRuntimeOutput(continuationRequested)
    sink.onRuntimeOutput({
      raw: { text: 'hi' },
      normalized: [],
      rawContentType: 'durable_event',
    })

    expect(entry.status).toBe('idle')
    expect(consoleError).toHaveBeenCalledTimes(1)
    consoleError.mockRestore()
  })

  it('settles the turn to idle on terminal', () => {
    const entry = makeEntry()
    const cleanup = makeCleanup()
    const sink = createBufferSink(entry, cleanup)
    sink.onRuntimeOutput(turnStarted)

    sink.onTerminal({ status: 'completed' })

    expect(entry.status).toBe('idle')
  })
})
