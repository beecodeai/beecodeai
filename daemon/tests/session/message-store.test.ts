/**
 * message-store/sqlite-store 单元测试
 */

import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { serializeRawForStore } from '../../src/session/message-store/schema'
import {
  openSessionDatabase,
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'message-store-test-'))
}

function openStore(sessionId: number, dbPath: string) {
  const writer = new SessionMessageWriter(sessionId, dbPath)
  const reader = new SessionMessageReader(sessionId, dbPath)
  return {
    append: writer.append.bind(writer),
    maxSeq: reader.maxSeq.bind(reader),
    listAfter: reader.listAfter.bind(reader),
    listNormalizedAfter: reader.listNormalizedAfter.bind(reader),
    listNormalizedPage: reader.listNormalizedPage.bind(reader),
    close: () => {
      reader.close()
      writer.close()
    },
  }
}

describe('SessionMessageWriter and SessionMessageReader', () => {
  let dbPath: string
  let store: ReturnType<typeof openStore>

  beforeEach(() => {
    const dir = tempDir()
    dbPath = join(dir, 'test-store.sqlite')
    store = openStore(129746, dbPath)
  })

  afterEach(() => {
    try {
      store.close()
    } catch {
      // ignore
    }
    try {
      rmSync(dbPath, { recursive: true, force: true })
    } catch {
      // ignore
    }
  })

  it('creates table and indexes on construction', () => {
    // 验证 maxSeq = 0（空 store）
    expect(store.maxSeq()).toBe(0)
  })

  it('keeps Task Event identity and cursor metadata out of the Message Store schema', () => {
    const sqlite = new Database(dbPath, { readonly: true })
    try {
      const tables = sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>
      const columns = sqlite.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>

      expect(tables.map(({ name }) => name)).toEqual(['messages', 'sqlite_sequence'])
      expect(columns.map(({ name }) => name)).toEqual([
        'seq',
        'createdAt',
        'runtimeType',
        'kind',
        'contentType',
        'refSeq',
        'content',
      ])
      expect(columns.map(({ name }) => name)).not.toEqual(
        expect.arrayContaining(['event_id', 'task_event_id', 'lastConsumedEventId']),
      )
    } finally {
      sqlite.close()
    }
  })

  it('appends raw + normalized and returns correct seqs', () => {
    const result = store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({ type: 'assistant', text: 'hello' }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null, // will be set by store
          content: JSON.stringify({ type: 'assistant', text: 'hello' }),
        },
      ],
    )

    expect(result.rawSeq).toBe(1)
    expect(result.normalizedSeqs).toEqual([2])
    expect(store.maxSeq()).toBe(2)
  })

  it('returns the transaction watermark and reads the full committed interval', () => {
    store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'delta_chunk',
        refSeq: null,
        content: JSON.stringify({ delta: 'thinking' }),
      },
      [],
    )
    const result = store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed' }),
      },
      [],
    )

    expect(result.committedThrough).toBe(2)
    expect(store.listAfter(0, result.committedThrough)).toMatchObject([
      {
        seq: 1,
        kind: 'raw',
        contentType: 'delta_chunk',
        content: { delta: 'thinking' },
      },
      {
        seq: 2,
        kind: 'raw',
        contentType: 'control_fact',
        content: { type: 'TurnEnded', outcome: 'completed' },
      },
    ])
  })

  it('returns the committed normalized messages for live stream projection', () => {
    const createdAt = 1_784_251_200_000
    const result = store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ role: 'user', content: 'hello' }),
        createdAt,
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'user_prompt',
          refSeq: null,
          content: JSON.stringify({ text: 'hello' }),
          createdAt,
        },
      ],
    )

    expect(result.normalizedMessages).toEqual([
      {
        sessionId: 129746,
        runtimeType: 'claude',
        seq: 2,
        kind: 'normalized',
        contentType: 'user_prompt',
        refSeq: 1,
        content: { text: 'hello' },
        createdAt,
      },
    ])
  })

  it('refSeq of normalized points to raw seq', () => {
    store.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'thread_item',
        refSeq: null,
        content: JSON.stringify({ type: 'agentMessage', text: 'hi' }),
      },
      [
        {
          runtimeType: 'codex',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ type: 'assistant', text: 'hi' }),
        },
      ],
    )

    const messages = store.listNormalizedAfter(0)
    expect(messages).toHaveLength(1)
    expect(messages[0].refSeq).toBe(1) // points to raw
    expect(messages[0].kind).toBe('normalized')
    expect(messages[0].runtimeType).toBe('codex')
  })

  it('listNormalizedAfter respects afterSeq', () => {
    // append 2 raw + 2 normalized pairs
    store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{"seq":1}',
        },
      ],
    )
    store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{"seq":2}',
        },
      ],
    )

    // afterSeq=1 should skip first normalized (seq 2), return second (seq 4)
    const after1 = store.listNormalizedAfter(1)
    expect(after1).toHaveLength(2)

    // afterSeq=3 should skip both
    const after3 = store.listNormalizedAfter(3)
    expect(after3).toHaveLength(1)
  })

  it('listNormalizedPage paginates correctly', () => {
    // append 5 raw + 5 normalized
    for (let i = 0; i < 5; i++) {
      store.append(
        {
          runtimeType: 'claude',
          kind: 'raw',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{}',
        },
        [
          {
            runtimeType: 'claude',
            kind: 'normalized',
            contentType: 'sdk_message',
            refSeq: null,
            content: JSON.stringify({ idx: i }),
          },
        ],
      )
    }

    const maxSeq = store.maxSeq()
    expect(maxSeq).toBe(10) // 5 raw + 5 normalized

    // 第一页：beforeSeq = maxSeq + 1, limit = 2
    const page1 = store.listNormalizedPage({ beforeSeq: maxSeq + 1, limit: 2 })
    expect(page1.messages).toHaveLength(2)
    expect(page1.hasMore).toBe(true)
    // messages should be in ascending order
    expect((page1.messages[0].content as { idx: number }).idx).toBe(3)
    expect((page1.messages[1].content as { idx: number }).idx).toBe(4)

    // 第二页
    const mids = page1.messages[0].seq
    const page2 = store.listNormalizedPage({ beforeSeq: mids, limit: 2 })
    expect(page2.messages).toHaveLength(2)
    expect(page2.hasMore).toBe(true)
    expect((page2.messages[0].content as { idx: number }).idx).toBe(1)
    expect((page2.messages[1].content as { idx: number }).idx).toBe(2)

    // 第三页（最后）
    const first = page2.messages[0].seq
    const page3 = store.listNormalizedPage({ beforeSeq: first, limit: 2 })
    expect(page3.messages).toHaveLength(1) // only idx 0
    expect(page3.hasMore).toBe(false)
    expect((page3.messages[0].content as { idx: number }).idx).toBe(0)
  })

  it('maxSeq includes raw rows', () => {
    // append raw only (dropped event, no normalized)
    store.append(
      { runtimeType: 'claude', kind: 'raw', contentType: 'unknown', refSeq: null, content: '{}' },
      [],
    )

    expect(store.maxSeq()).toBe(1)
    // no normalized messages
    expect(store.listNormalizedAfter(0)).toHaveLength(0)
  })

  it('snapshotSeq matches maxSeq for client sync', () => {
    store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{"msg":1}',
        },
      ],
    )

    // snapshotSeq after first append
    expect(store.maxSeq()).toBe(2)

    // sequence order is preserved
    const messages = store.listNormalizedAfter(0)
    expect(messages[0].seq).toBe(2)
  })

  it('empty store returns empty list and maxSeq=0', () => {
    expect(store.maxSeq()).toBe(0)
    expect(store.listNormalizedAfter(0)).toHaveLength(0)
    expect(store.listNormalizedPage({ beforeSeq: 999, limit: 10 }).messages).toHaveLength(0)
  })

  it('handles 1→N cardinality (codex fileChange)', () => {
    const result = store.append(
      {
        runtimeType: 'codex',
        kind: 'raw',
        contentType: 'thread_item',
        refSeq: null,
        content: JSON.stringify({
          type: 'fileChange',
          changes: [{ path: 'a.ts' }, { path: 'b.ts' }],
        }),
      },
      [
        {
          runtimeType: 'codex',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ path: 'a.ts' }),
        },
        {
          runtimeType: 'codex',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ path: 'b.ts' }),
        },
      ],
    )

    expect(result.rawSeq).toBe(1)
    expect(result.normalizedSeqs).toHaveLength(2)
    expect(result.normalizedSeqs).toEqual([2, 3])

    // both normalized point to same raw
    const messages = store.listNormalizedAfter(0)
    expect(messages[0].refSeq).toBe(1)
    expect(messages[1].refSeq).toBe(1)
  })

  it('handles Goose N→1 cardinality (delta raw-only + aggregated_text + normalized)', () => {
    // N delta_chunk raw-only → 1 aggregated_text raw + 1 normalized
    store.append(
      {
        runtimeType: 'goose',
        kind: 'raw',
        contentType: 'delta_chunk',
        refSeq: null,
        content: '{"text":"hello"}',
      },
      [],
    )
    store.append(
      {
        runtimeType: 'goose',
        kind: 'raw',
        contentType: 'delta_chunk',
        refSeq: null,
        content: '{"text":" world"}',
      },
      [],
    )
    const result = store.append(
      {
        runtimeType: 'goose',
        kind: 'raw',
        contentType: 'aggregated_text',
        refSeq: null,
        content: JSON.stringify({
          type: 'aggregated_text',
          kind: 'text',
          chunkCount: 2,
          reason: 'turn_completed',
        }),
      },
      [
        {
          runtimeType: 'goose',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{"text":"hello world"}',
        },
      ],
    )
    expect(store.maxSeq()).toBe(4)
    const msgs = store.listNormalizedAfter(0)
    expect(msgs).toHaveLength(1)
    expect(msgs[0].refSeq).toBe(result.rawSeq)
    expect(msgs[0].contentType).toBe('sdk_message')
  })

  it('reads 100k committed rows in continuous seq order', () => {
    store.close()
    const sqlite = new Database(dbPath)
    const insert = sqlite.prepare(
      'INSERT INTO messages(createdAt, runtimeType, kind, contentType, refSeq, content) VALUES (?, ?, ?, ?, ?, ?)',
    )
    sqlite.transaction(() => {
      for (let i = 0; i < 50_000; i++) {
        insert.run(i, 'claude', 'raw', 'sdk_message', null, JSON.stringify({ i }))
        insert.run(i, 'claude', 'normalized', 'sdk_message', i * 2 + 1, JSON.stringify({ i }))
      }
    })()
    insert.finalize()
    sqlite.close()
    store = openStore(129746, dbPath)

    const rows = store.listAfter(0, store.maxSeq())
    expect(rows).toHaveLength(100_000)
    expect(rows[0]?.seq).toBe(1)
    expect(rows.at(-1)?.seq).toBe(100_000)
    expect(rows.every((row, index) => row.seq === index + 1)).toBe(true)
  }, 15_000)

  it('accepts durable_event contentType for OpenCode/Pi raw events', () => {
    const result = store.append(
      {
        runtimeType: 'opencode',
        kind: 'raw',
        contentType: 'durable_event',
        refSeq: null,
        content: JSON.stringify({
          type: 'session.next.step.started',
          data: { timestamp: Date.now() },
        }),
      },
      [],
    )
    expect(result.rawSeq).toBe(1)
    expect(result.normalizedSeqs).toHaveLength(0)
  })

  it('user_prompt written with raw+normalized contentType', () => {
    const result = store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'user_prompt',
        refSeq: null,
        content: JSON.stringify({ role: 'user', content: 'hello' }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ role: 'user', content: 'hello' }),
        },
      ],
    )
    expect(store.maxSeq()).toBe(2)
    const msgs = store.listNormalizedAfter(0)
    expect(msgs[0].refSeq).toBe(result.rawSeq)
    expect(msgs[0].contentType).toBe('sdk_message')
  })

  it('close releases SQLite statements so the file can take an exclusive lock', () => {
    store.maxSeq()
    store.close()

    const locker = new Database(dbPath)
    try {
      expect(() => locker.exec('PRAGMA journal_mode=DELETE')).not.toThrow()
      expect(() =>
        locker.exec(
          'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE messages SET content = content',
        ),
      ).not.toThrow()
      locker.exec('ROLLBACK')
    } finally {
      locker.close()
    }
  })

  it('close + reopen preserves data through a fresh writer and reader', () => {
    store.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: '{}',
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: '{"msg":1}',
        },
      ],
    )
    store.close()
    const reopened = openStore(129746, dbPath)
    try {
      expect(reopened.maxSeq()).toBe(2)
      expect(reopened.listNormalizedAfter(0)).toHaveLength(1)
    } finally {
      reopened.close()
    }
  })
})

describe('serializeRawForStore', () => {
  it('serializes Error objects with name/message/stack', () => {
    const err = new Error('test error')
    const json = serializeRawForStore(err)
    const parsed = JSON.parse(json)
    expect(parsed.__error__).toBe(true)
    expect(parsed.name).toBe('Error')
    expect(parsed.message).toBe('test error')
    expect(typeof parsed.stack).toBe('string')
  })

  it('serializes BigInt', () => {
    const json = serializeRawForStore({ value: BigInt(12345) })
    expect(json).toContain('__bigint__:12345')
  })

  it('serializes Buffer as base64', () => {
    const buf = Buffer.from('hello')
    const json = serializeRawForStore(buf)
    expect(json).toContain('__base64__:aGVsbG8=')
  })

  it('serializes Uint8Array as base64', () => {
    const arr = new Uint8Array([1, 2, 3])
    const json = serializeRawForStore(arr)
    expect(json).toContain('__base64__:AQID')
  })

  it('handles circular references', () => {
    const obj: Record<string, unknown> = { name: 'root' }
    obj.self = obj
    const json = serializeRawForStore(obj)
    expect(json).toContain('__circular__')
    // should not throw
    const parsed = JSON.parse(json)
    expect(parsed.name).toBe('root')
  })

  it('handles JSON.stringify failure gracefully', () => {
    // Create an object with a toJSON that throws
    const bad = {
      toJSON() {
        throw new Error('cannot serialize')
      },
    }
    const json = serializeRawForStore(bad)
    const parsed = JSON.parse(json)
    expect(parsed.__serialization_error__).toBe(true)
  })
})

describe('SessionMessageWriter busy_timeout', () => {
  it('并发独占锁下等待而不是立即失败（close→resume 重开竞态）', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'busy.sqlite')
    const holder = Bun.spawn(
      [
        'bun',
        '-e',
        `const { Database } = require('bun:sqlite')
const db = new Database(${JSON.stringify(dbPath)})
db.exec('PRAGMA journal_mode = WAL;')
db.exec('BEGIN EXCLUSIVE')
setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0) }, 400)`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      const startedAt = Date.now()
      const writer = new SessionMessageWriter(1, dbPath)
      const waitedMs = Date.now() - startedAt
      writer.close()
      // 没有 busy_timeout 时这里会在 0ms 抛 SQLITE_BUSY；有则会等锁释放后成功。
      expect(waitedMs).toBeGreaterThan(100)
    } finally {
      await holder.exited
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("busy_timeout=0 时走有界重试，锁释放后仍能打开（A' 兜底）", async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'retry.sqlite')
    const holder = Bun.spawn(
      [
        'bun',
        '-e',
        `const { Database } = require('bun:sqlite')
const db = new Database(${JSON.stringify(dbPath)})
db.exec('CREATE TABLE IF NOT EXISTS t(a)')
db.exec('BEGIN EXCLUSIVE')
setTimeout(() => { db.exec('COMMIT'); db.close(); process.exit(0) }, 400)`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 100))
      // 持锁者未切 WAL，因此 journal_mode=WAL 需要独占锁；busy_timeout=0 让第一次尝试
      // 立即 SQLITE_BUSY，由 openSessionDatabase 的有界重试兜底。
      const db = openSessionDatabase(dbPath, 0)
      db.close()
    } finally {
      await holder.exited
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('锁始终不释放时有界重试后抛错（不无限等待）', async () => {
    const dir = tempDir()
    const dbPath = join(dir, 'stuck.sqlite')
    const holder = Bun.spawn(
      [
        'bun',
        '-e',
        `const { Database } = require('bun:sqlite')
const db = new Database(${JSON.stringify(dbPath)})
db.exec('CREATE TABLE IF NOT EXISTS t(a)')
db.exec('BEGIN EXCLUSIVE')
setInterval(() => {}, 1000)`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    try {
      await new Promise((resolve) => setTimeout(resolve, 250))
      const startedAt = Date.now()
      let caught: unknown
      try {
        openSessionDatabase(dbPath, 0)
      } catch (error) {
        caught = error
      }
      expect((caught as { code?: string } | undefined)?.code).toMatch(/^SQLITE_BUSY/)
      // busy_timeout=0 时每次尝试立即失败，总耗时只有 2×200ms 延迟。
      expect(Date.now() - startedAt).toBeLessThan(2000)
    } finally {
      holder.kill()
      await holder.exited
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
