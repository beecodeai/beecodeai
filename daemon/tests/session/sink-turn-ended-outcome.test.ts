/**
 * turn 终态回调带上 outcome：正常结束与出错都会触发（重置两条路都要执行），
 * 但提醒只该在正常结束时进行——由消费方按 outcome 决定。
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
  return mkdtempSync(join(TMP_ROOT, 'sink-turn-ended-outcome-test-'))
}

function makeEntry(writer: SessionMessageWriter, reader: SessionMessageReader): SessionEntry {
  return {
    sessionId: 44793,
    agentId: 75,
    taskId: 44793,
    runtimeType: 'deepseekharness',
    session: null as never,
    turnQueue: new TurnQueue<QueuedTaskEvent>(),
    buffer: new SessionStreamBufferManager().create(44793),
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

describe('turn 终态回调的 outcome', () => {
  let writer: SessionMessageWriter
  let reader: SessionMessageReader
  let entry: SessionEntry
  let tempDirPath: string

  beforeEach(() => {
    tempDirPath = tempDir()
    const dbPath = join(tempDirPath, 'sink-turn-ended-outcome.sqlite')
    writer = new SessionMessageWriter('test-sink-turn-ended-outcome', dbPath)
    reader = new SessionMessageReader('test-sink-turn-ended-outcome', dbPath)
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

  function sink(onTurnEnded: (sessionId: number, outcome: 'completed' | 'turn-error') => void) {
    return createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      scheduleIdleTimer: () => {},
      onTurnEnded,
    })
  }

  it('正常结束带上 completed', () => {
    const onTurnEnded = vi.fn()
    const target = sink(onTurnEnded)

    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('completed'))

    expect(onTurnEnded).toHaveBeenCalledTimes(1)
    expect(onTurnEnded).toHaveBeenCalledWith(44793, 'completed')
  })

  it('出错结束也触发，并带上 turn-error', () => {
    const onTurnEnded = vi.fn()
    const target = sink(onTurnEnded)

    target.onRuntimeOutput(turnStarted())
    target.onRuntimeOutput(turnEnded('turn-error'))

    expect(onTurnEnded).toHaveBeenCalledTimes(1)
    expect(onTurnEnded).toHaveBeenCalledWith(44793, 'turn-error')
  })
})
