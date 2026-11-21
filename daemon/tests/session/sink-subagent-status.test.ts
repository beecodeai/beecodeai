/**
 * 后台子代理活跃性 → 会话状态（sink-factory 投影）。
 *
 * 语义：只要有活跃子代理，会话就不显示空闲；最后一个子代理结束且没有在跑 turn 时回 idle。
 * 该信号是内部状态信号，不投影给客户端消息流。
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStreamBufferManager } from '../../src/session/buffer'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import { createBufferSink } from '../../src/session/sink-factory'
import { type QueuedTaskEvent, TurnQueue } from '../../src/session/turn-queue'
import type { SessionEntry } from '../../src/session/types'

const TMP_ROOT = join(import.meta.dirname, '../../tmp')

function tempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TMP_ROOT, 'sink-subagent-test-'))
}

function makeEntry(writer: SessionMessageWriter, reader: SessionMessageReader): SessionEntry {
  return {
    sessionId: 44249,
    agentId: 80,
    taskId: 44249,
    runtimeType: 'deepseekharness',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: new SessionStreamBufferManager().create(44249),
    status: 'idle',
    turnActive: false,
    subagentActive: false,
    jobActive: false,
    lastActiveAt: Date.now(),
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    messageWriter: writer,
    messageReader: reader,
  }
}

function activity(active: boolean) {
  return {
    raw: { type: 'SubagentActivityChanged', active },
    normalized: [],
    rawContentType: 'control_fact' as const,
  }
}

function turnStarted() {
  return { raw: { type: 'TurnStarted' }, normalized: [], rawContentType: 'control_fact' as const }
}

function turnEnded(outcome: 'completed' | 'turn-error') {
  return {
    raw: {
      type: 'TurnEnded',
      outcome,
      ...(outcome === 'turn-error' ? { errorMessage: 'provider 400' } : {}),
    },
    normalized: [],
    rawContentType: 'control_fact' as const,
  }
}

describe('subagent activity keeps the session running', () => {
  let writer: SessionMessageWriter
  let reader: SessionMessageReader
  let entry: SessionEntry
  let tempDirPath: string

  beforeEach(() => {
    tempDirPath = tempDir()
    const dbPath = join(tempDirPath, 'sink-subagent.sqlite')
    writer = new SessionMessageWriter('test-sink-subagent', dbPath)
    reader = new SessionMessageReader('test-sink-subagent', dbPath)
    entry = makeEntry(writer, reader)
  })

  afterEach(() => {
    try {
      reader.close()
    } catch {
      // ignore
    }
    try {
      writer.close()
    } catch {
      // ignore
    }
    rmSync(tempDirPath, { recursive: true, force: true })
  })

  it('shows background task after the parent turn ends, then returns to idle when the last subagent ends', () => {
    const statuses: string[] = []
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
      onStatusChange: (_sessionId, status) => statuses.push(status),
    })

    sink.onRuntimeOutput(activity(true))
    expect(entry.status).toBe('background_running')

    sink.onRuntimeOutput(turnStarted())
    expect(entry.turnActive).toBe(true)
    expect(entry.status).toBe('turn_running')

    sink.onRuntimeOutput(turnEnded('completed'))
    expect(entry.turnActive).toBe(false)
    expect(entry.status).toBe('background_running')

    sink.onRuntimeOutput(activity(false))
    expect(entry.status).toBe('idle')
    expect(statuses).toEqual(['background_running', 'turn_running', 'background_running', 'idle'])
  })

  it('does not change the status when a subagent ends while the parent turn is still running', () => {
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
    })

    sink.onRuntimeOutput(turnStarted())
    sink.onRuntimeOutput(activity(true))
    sink.onRuntimeOutput(activity(false))

    expect(entry.status).toBe('turn_running')
    expect(entry.subagentActive).toBe(false)
  })

  it('keeps the previous turn error while a subagent is still active', () => {
    const onTurnError = vi.fn()
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
      onTurnError,
    })

    sink.onRuntimeOutput(activity(true))
    expect(entry.status).toBe('background_running')
    sink.onRuntimeOutput(turnStarted())
    sink.onRuntimeOutput(turnEnded('turn-error'))

    expect(entry.status).toBe('turn_error')
    expect(onTurnError).toHaveBeenCalledWith(44249, {
      code: 'TURN_ERROR',
      message: 'provider 400',
    })

    sink.onRuntimeOutput(activity(false))
    expect(entry.status).toBe('turn_error')
    expect(entry.subagentActive).toBe(false)
  })

  it('stores and broadcasts the signal so the session timeline can show it', () => {
    const received: unknown[] = []
    entry.buffer.addListener((event) => received.push(event.event))
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
    })

    sink.onRuntimeOutput(activity(true))

    expect(
      received.some(
        (event) =>
          (event as { kind?: string; data?: { type?: string } }).kind === 'control_fact' &&
          (event as { data?: { type?: string } }).data?.type === 'SubagentActivityChanged',
      ),
    ).toBe(true)
    const facts = reader
      .listAfter(0, reader.maxSeq())
      .filter((row) => row.contentType === 'control_fact')
      .map((row) => row.content)
    expect(facts).toContainEqual({ type: 'SubagentActivityChanged', active: true })
  })
})
