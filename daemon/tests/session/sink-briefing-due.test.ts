/**
 * turn 终态 / 最后一个后台子代理结束时触发收口检查（sink-factory 投影）。
 *
 * 触发点是「真正的停下」：正常结束的 turn，以及没有在跑 turn 时最后一个后台子代理结束。
 * 判定本身在 Server；这里只断言调用的时机。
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
  return mkdtempSync(join(TMP_ROOT, 'sink-briefing-due-test-'))
}

function makeEntry(writer: SessionMessageWriter, reader: SessionMessageReader): SessionEntry {
  return {
    sessionId: 44295,
    agentId: 75,
    taskId: 44295,
    runtimeType: 'deepseekharness',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: new SessionStreamBufferManager().create(44295),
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

function jobActivity(active: boolean) {
  return {
    raw: { type: 'JobActivityChanged', active },
    normalized: [],
    rawContentType: 'control_fact' as const,
  }
}

function turnStarted() {
  return { raw: { type: 'TurnStarted' }, normalized: [], rawContentType: 'control_fact' as const }
}

function turnEnded(outcome: 'completed' | 'turn-error' = 'completed') {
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

describe('briefing due trigger', () => {
  let writer: SessionMessageWriter
  let reader: SessionMessageReader
  let entry: SessionEntry
  let tempDirPath: string

  beforeEach(() => {
    tempDirPath = tempDir()
    const dbPath = join(tempDirPath, 'sink-briefing-due.sqlite')
    writer = new SessionMessageWriter('test-sink-briefing-due', dbPath)
    reader = new SessionMessageReader('test-sink-briefing-due', dbPath)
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

  function sink(onBriefingDueCandidate: () => void) {
    return createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
      onBriefingDueCandidate,
    })
  }

  it('checks once when a turn ends normally', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('completed'))

    expect(onBriefingDueCandidate).toHaveBeenCalledTimes(1)
    expect(onBriefingDueCandidate).toHaveBeenCalledWith(44295)
  })

  it('does not check when the turn ends with an error', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('turn-error'))

    expect(onBriefingDueCandidate).not.toHaveBeenCalled()
  })

  it('checks when the last subagent ends after a failed turn', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(activity(true))
    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('turn-error'))
    expect(onBriefingDueCandidate).not.toHaveBeenCalled()

    target.onRuntimeOutput(activity(false))
    expect(onBriefingDueCandidate).toHaveBeenCalledTimes(1)
    expect(entry.status).toBe('turn_error')
  })

  it('checks when the last job ends after a failed turn', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(jobActivity(true))
    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('turn-error'))
    expect(onBriefingDueCandidate).not.toHaveBeenCalled()

    target.onRuntimeOutput(jobActivity(false))
    expect(onBriefingDueCandidate).toHaveBeenCalledTimes(1)
    expect(entry.status).toBe('turn_error')
  })

  it('does not check when a subagent keeps the session running after the turn ends', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(activity(true))
    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('completed'))
    expect(onBriefingDueCandidate).not.toHaveBeenCalled()

    // 最后一个子代理结束、父 turn 已结束：这才是真正的停下。
    target.onRuntimeOutput(activity(false))
    expect(onBriefingDueCandidate).toHaveBeenCalledTimes(1)
  })

  it('does not check when a subagent ends while the parent turn is still running', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(activity(true))
    target.onRuntimeOutput(activity(false))

    expect(onBriefingDueCandidate).not.toHaveBeenCalled()
  })

  it('does not check for a closed turn queue', () => {
    const onBriefingDueCandidate = vi.fn()
    const target = sink(onBriefingDueCandidate)

    entry.turnQueue.close()
    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('completed'))

    expect(onBriefingDueCandidate).not.toHaveBeenCalled()
  })

  it('keeps the turn terminal even if the check throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const target = sink(() => {
      throw new Error('check failed')
    })

    target.onRuntimeOutput(turnStarted())
    expect(() => target.onRuntimeOutput(turnEnded('completed'))).not.toThrow()
    expect(entry.turnActive).toBe(false)
    expect(error).toHaveBeenCalled()
    error.mockRestore()
  })
})
