/**
 * sink-factory.ts 端到端测试 — 验证 RuntimeOutput.rawContentType 忠实写入 store
 *
 * 覆盖: thread_item, durable_event, delta_chunk, aggregated_text, sdk_message, error
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStreamBufferManager } from '../../src/session/buffer'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from '../../src/session/normalized-message-event'
import { createBufferSink } from '../../src/session/sink-factory'
import type { SessionEntry } from '../../src/session/types'

const TMP_ROOT = join(import.meta.dirname, '../../tmp')

function tempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TMP_ROOT, 'sink-ct-test-'))
}

function makeEntry(writer: SessionMessageWriter, reader: SessionMessageReader): SessionEntry {
  return {
    sessionId: 48644,
    agentId: 603396,
    taskId: 1013,
    runtimeType: 'test',
    session: null as never,
    turnQueue: null as never,
    buffer: new SessionStreamBufferManager().create(48644),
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

describe('createBufferSink onRuntimeOutput → store contentType', () => {
  let writer: SessionMessageWriter
  let reader: SessionMessageReader
  let dbPath: string
  let tempDirPath: string
  let entry: SessionEntry

  beforeEach(() => {
    tempDirPath = tempDir()
    dbPath = join(tempDirPath, 'sink-ct.sqlite')
    writer = new SessionMessageWriter('test-sink-ct', dbPath)
    reader = new SessionMessageReader('test-sink-ct', dbPath)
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
    try {
      rmSync(tempDirPath, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('broadcasts the same event projection that store replay will use', () => {
    const received: unknown[] = []
    entry.buffer.addListener((event) => received.push(event))
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
    })

    sink.onRuntimeOutput({
      raw: { source: 'test' },
      normalized: [{ type: 'assistant', message: { role: 'assistant', content: [] } }] as never[],
      rawContentType: 'sdk_message',
    })
    sink.onRuntimeOutput({
      raw: { delta: 'raw-only gap' },
      normalized: [],
      rawContentType: 'delta_chunk',
    })
    sink.onRuntimeOutput({
      raw: { source: 'second' },
      normalized: [
        { type: 'assistant', message: { role: 'assistant', content: ['two'] } },
      ] as never[],
      rawContentType: 'sdk_message',
    })

    const stored = reader.listNormalizedAfter(0)
    const history = reader.listNormalizedPage({ beforeSeq: reader.maxSeq() + 1, limit: 10 })
    expect(history.messages).toEqual(stored)
    expect(stored.map((message) => message.refSeq)).toEqual([1, 4])
    expect(received).toEqual(stored.map(normalizedSessionMessageToSequencedEvent))
  })

  it('updates runtime output activity after a raw-only output is committed', () => {
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
    })

    sink.onRuntimeOutput({
      raw: { method: 'item/reasoning/textDelta', params: { delta: 'thinking' } },
      normalized: [],
      rawContentType: 'delta_chunk',
    })

    expect(entry.lastRuntimeOutputAt).toBeGreaterThan(0)
    expect(entry.runtimeOutputCount).toBe(1)
  })

  it('reports projector read failures without throwing into the Runtime consumer', () => {
    const error = new Error('SQLiteError: disk I/O error')
    reader.listAfter = vi.fn(() => {
      throw error
    })
    const onMessageStoreError = vi.fn()
    const sink = createBufferSink(entry, {
      entries: new Map([[entry.sessionId, entry]]),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      onMessageStoreError,
    })

    expect(() =>
      sink.onRuntimeOutput({
        raw: { source: 'test' },
        normalized: [{ type: 'assistant' }] as never[],
        rawContentType: 'sdk_message',
      }),
    ).not.toThrow()
    expect(onMessageStoreError).toHaveBeenCalledWith(entry, error)
    expect(entry.buffer.completed).toBe(false)
  })

  it('does not let runtime death finalize a session already closing intentionally', () => {
    entry.status = 'closing'
    const entries = new Map([[entry.sessionId, entry]])
    const buffers = { remove: vi.fn() }
    const onSessionDead = vi.fn()
    const sink = createBufferSink(entry, {
      entries,
      buffers,
      clearIdleTimer: () => {},
      onSessionDead,
    })

    sink.onTerminal({
      status: 'error',
      error: { code: 'KILLED', message: 'cgroup killed runtime' },
    })

    expect(entries.get(entry.sessionId)).toBe(entry)
    expect(buffers.remove).not.toHaveBeenCalled()
    expect(onSessionDead).not.toHaveBeenCalled()
    expect(reader.maxSeq()).toBe(0)
  })

  // ── closing 边界不可逆：所有晚到 terminal/output 都必须被屏蔽 ──
  // sink.onRuntimeOutput / onTerminal 在顶部检查 entry.status === 'closing'。
  // 这防止 stall-detector 的 beginClose→kill→close 流程中，Runtime consumer
  // 在被杀前后产出的 completed/turn-error/晚到 output 抢先改写状态、复活 session
  // 或把消息写到 terminal 之后。

  it('does not let a late completed terminal revive a session already closing', () => {
    entry.status = 'closing'
    const entries = new Map([[entry.sessionId, entry]])
    const buffers = { remove: vi.fn() }
    const onStatusChange = vi.fn()
    const sink = createBufferSink(entry, {
      entries,
      buffers,
      clearIdleTimer: () => {},
      onStatusChange,
    })

    sink.onTerminal({ status: 'completed' })

    // closing 不可逆：completed 不能把 status 改回 idle，也不广播状态变更
    expect(entry.status).toBe('closing')
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(reader.maxSeq()).toBe(0)
  })

  it('does not let a late turn-error terminal fire onTurnError for a session already closing', () => {
    entry.status = 'closing'
    const entries = new Map([[entry.sessionId, entry]])
    const buffers = { remove: vi.fn() }
    const onTurnError = vi.fn()
    const onStatusChange = vi.fn()
    const sink = createBufferSink(entry, {
      entries,
      buffers,
      clearIdleTimer: () => {},
      onTurnError,
      onStatusChange,
    })

    sink.onTerminal({ status: 'turn-error', errorMessage: 'late provider error' })

    expect(entry.status).toBe('closing')
    expect(onTurnError).not.toHaveBeenCalled()
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(reader.maxSeq()).toBe(0)
  })

  it('does not commit late runtime output (nor refresh activity) once closing', () => {
    entry.status = 'closing'
    const previousCount = entry.runtimeOutputCount
    const previousOutputAt = entry.lastRuntimeOutputAt
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
    })

    sink.onRuntimeOutput({
      raw: { method: 'item/reasoning/textDelta', params: { delta: 'late' } },
      normalized: [],
      rawContentType: 'delta_chunk',
    })

    // 晚到 output 既不写 store，也不刷新 RuntimeOutput 水位（否则会干扰已确认的停滞判定）
    expect(reader.maxSeq()).toBe(0)
    expect(entry.runtimeOutputCount).toBe(previousCount)
    expect(entry.lastRuntimeOutputAt).toBe(previousOutputAt)
  })

  it('stores original CodeBuddy usage_update and unknown payloads as raw rows', () => {
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
    })
    const usageUpdate = {
      type: 'system',
      subtype: 'usage_update',
      uuid: 'uuid-usage',
      session_id: 'cb-sess-1',
      _meta: {
        'codebuddy.ai/turnUsage': {
          version: 1,
          scope: 'turn',
          kind: 'stage',
          requestId: 'req-1',
          stage: { id: 'model:m1', source: 'model', usage: { input_tokens: 1200 } },
          total: { usage: { input_tokens: 1200 }, creditStatus: 'known' },
        },
      },
    }
    const unknownMessage = { type: 'keepalive', ts: 123 }

    sink.onRuntimeOutput({ raw: usageUpdate, normalized: [], rawContentType: 'sdk_message' })
    sink.onRuntimeOutput({ raw: unknownMessage, normalized: [], rawContentType: 'sdk_message' })

    const rawRows = reader.listAfter(0, reader.maxSeq()).filter((row) => row.kind === 'raw')
    expect(rawRows).toHaveLength(2)
    expect(rawRows[0].content).toEqual(usageUpdate)
    expect(rawRows[1].content).toEqual(unknownMessage)
  })

  function feedAndVerify(
    rawContentType: string,
    rawData: unknown,
    normalized: unknown[],
    description: string,
  ) {
    it(description, () => {
      const sink = createBufferSink(entry, {
        entries: new Map(),
        buffers: { remove: () => {} },
        clearIdleTimer: () => {},
      })

      sink.onRuntimeOutput({
        raw: rawData,
        normalized: normalized as never[],
        rawContentType: rawContentType as never,
      })

      // 验证写入确实发生了
      expect(reader.maxSeq()).toBeGreaterThanOrEqual(1)

      const rows = reader.listAfter(0, reader.maxSeq())
      const rawRow = rows.find((row) => row.kind === 'raw')
      const normRows = rows.filter((row) => row.kind === 'normalized')

      expect(rawRow).toBeDefined()
      expect(rawRow!.contentType).toBe(rawContentType)

      for (const normalizedRow of normRows) {
        expect(normalizedRow.contentType).toBe('sdk_message')
      }
    })
  }

  feedAndVerify(
    'thread_item',
    { type: 'agentMessage', id: '1', text: 'hello' },
    [{ type: 'assistant', text: 'hello' }],
    'thread_item (Codex) → raw=thread_item, normalized=sdk_message',
  )

  feedAndVerify(
    'durable_event',
    { type: 'session.next.step.started', data: {} },
    [],
    'durable_event (OpenCode/Pi raw-only) → raw=durable_event, no normalized',
  )

  feedAndVerify(
    'delta_chunk',
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'h' } },
    [],
    'delta_chunk (Goose/Kimi raw-only) → raw=delta_chunk, no normalized',
  )

  feedAndVerify(
    'aggregated_text',
    { type: 'aggregated_text', kind: 'text', chunkCount: 5 },
    [{ type: 'assistant', text: 'aggregated content' }],
    'aggregated_text (Goose/Kimi flush) → raw=aggregated_text, normalized=sdk_message',
  )

  feedAndVerify(
    'sdk_message',
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    [{ type: 'assistant', text: 'hi' }],
    'sdk_message (Claude/QwenCode/CodeBuddy) → raw=sdk_message, normalized=sdk_message',
  )

  feedAndVerify(
    'error',
    { message: 'API error', code: 'InternalError' },
    [{ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'API error' }],
    'error → raw=error, normalized=sdk_message',
  )
})
