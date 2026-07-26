/**
 * sink-factory.ts 端到端测试 — 验证 RuntimeOutput.rawContentType 忠实写入 store
 *
 * 覆盖: thread_item, durable_event, delta_chunk, aggregated_text, sdk_message, error
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionStreamBufferManager } from '../../src/session/buffer'
import { closeStore, SessionSqliteStore } from '../../src/session/message-store/sqlite-store'
import { normalizedSessionMessageToSequencedEvent } from '../../src/session/normalized-message-event'
import { createBufferSink } from '../../src/session/sink-factory'
import type { SessionEntry } from '../../src/session/types'

const TMP_ROOT = join(import.meta.dirname, '../../tmp')

function tempDir(): string {
  mkdirSync(TMP_ROOT, { recursive: true })
  return mkdtempSync(join(TMP_ROOT, 'sink-ct-test-'))
}

function makeEntry(store: SessionSqliteStore): SessionEntry {
  return {
    sessionId: 'test-sink-ct',
    agentId: 'a1',
    taskId: 't1',
    runtimeType: 'test',
    session: null as never,
    turnQueue: null as never,
    buffer: new SessionStreamBufferManager().create('test-sink-ct'),
    status: 'idle',
    lastActiveAt: Date.now(),
    lastRuntimeOutputAt: 0,
    runtimeOutputCount: 0,
    store,
  }
}

describe('createBufferSink onRuntimeOutput → store contentType', () => {
  let store: SessionSqliteStore
  let dbPath: string
  let tempDirPath: string
  let entry: SessionEntry

  beforeEach(() => {
    tempDirPath = tempDir()
    dbPath = join(tempDirPath, 'sink-ct.sqlite')
    store = new SessionSqliteStore('test-sink-ct', dbPath)
    entry = makeEntry(store)
  })

  afterEach(() => {
    try {
      store.close()
    } catch {
      // ignore
    }
    try {
      closeStore('test-sink-ct')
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
      store,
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

    const stored = store.listNormalizedAfter(0)
    const history = store.listNormalizedPage({ beforeSeq: store.maxSeq() + 1, limit: 10 })
    expect(history.messages).toEqual(stored)
    expect(stored.map((message) => message.refSeq)).toEqual([1, 4])
    expect(received).toEqual(stored.map(normalizedSessionMessageToSequencedEvent))
  })

  it('updates runtime output activity after a raw-only output is committed', () => {
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      store,
    })

    sink.onRuntimeOutput({
      raw: { method: 'item/reasoning/textDelta', params: { delta: 'thinking' } },
      normalized: [],
      rawContentType: 'delta_chunk',
    })

    expect(entry.lastRuntimeOutputAt).toBeGreaterThan(0)
    expect(entry.runtimeOutputCount).toBe(1)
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
      store,
      onSessionDead,
    })

    sink.onTerminal({
      status: 'error',
      error: { code: 'KILLED', message: 'cgroup killed runtime' },
    })

    expect(entries.get(entry.sessionId)).toBe(entry)
    expect(buffers.remove).not.toHaveBeenCalled()
    expect(onSessionDead).not.toHaveBeenCalled()
    expect(store.maxSeq()).toBe(0)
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
      store,
      onStatusChange,
    })

    sink.onTerminal({ status: 'completed' })

    // closing 不可逆：completed 不能把 status 改回 idle，也不广播状态变更
    expect(entry.status).toBe('closing')
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(store.maxSeq()).toBe(0)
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
      store,
      onTurnError,
      onStatusChange,
    })

    sink.onTerminal({ status: 'turn-error', errorMessage: 'late provider error' })

    expect(entry.status).toBe('closing')
    expect(onTurnError).not.toHaveBeenCalled()
    expect(onStatusChange).not.toHaveBeenCalled()
    expect(store.maxSeq()).toBe(0)
  })

  it('does not commit late runtime output (nor refresh activity) once closing', () => {
    entry.status = 'closing'
    const previousCount = entry.runtimeOutputCount
    const previousOutputAt = entry.lastRuntimeOutputAt
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
      store,
    })

    sink.onRuntimeOutput({
      raw: { method: 'item/reasoning/textDelta', params: { delta: 'late' } },
      normalized: [],
      rawContentType: 'delta_chunk',
    })

    // 晚到 output 既不写 store，也不刷新 RuntimeOutput 水位（否则会干扰已确认的停滞判定）
    expect(store.maxSeq()).toBe(0)
    expect(entry.runtimeOutputCount).toBe(previousCount)
    expect(entry.lastRuntimeOutputAt).toBe(previousOutputAt)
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
        store,
      })

      sink.onRuntimeOutput({
        raw: rawData,
        normalized: normalized as never[],
        rawContentType: rawContentType as never,
      })

      // 验证写入确实发生了
      expect(store.maxSeq()).toBeGreaterThanOrEqual(1)

      // 直接通过 better-sqlite3 验证 content_type 字段
      const db = (
        store as unknown as {
          db: { prepare: (sql: string) => { all: () => Array<Record<string, unknown>> } }
        }
      ).db
      if (db?.prepare) {
        const rows = db.prepare('SELECT content_type, kind FROM messages ORDER BY seq').all()
        // 应该有 raw 行和 normalized 行
        const rawRow = rows.find((r: Record<string, unknown>) => r.kind === 'raw')
        const normRows = rows.filter((r: Record<string, unknown>) => r.kind === 'normalized')

        expect(rawRow).toBeDefined()
        expect(rawRow!.content_type).toBe(rawContentType)

        for (const nr of normRows) {
          expect(nr.content_type).toBe('sdk_message')
        }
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
