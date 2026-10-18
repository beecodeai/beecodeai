/**
 * 上下文压缩计数（task 43979）：部分索引 + countCompactions。
 */
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MESSAGES_TABLE_DDL } from '../../src/session/message-store/schema'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'

const RAW = { runtimeType: 'deepseekharness', kind: 'raw' as const, refSeq: null }

function marker(): string {
  return JSON.stringify({ type: 'system', subtype: 'context_compaction' })
}

describe('context compaction count', () => {
  let dir: string
  let dbPath: string
  let writer: SessionMessageWriter
  let reader: SessionMessageReader

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'context-reset-test-'))
    dbPath = join(dir, 'session.sqlite')
    writer = new SessionMessageWriter(5179, dbPath)
    reader = new SessionMessageReader(5179, dbPath)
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
    rmSync(dir, { recursive: true, force: true })
  })

  function appendNormalized(contentType: string, content: string): void {
    writer.append({ ...RAW, contentType, kind: 'raw', content: '{}' } as never, [
      {
        runtimeType: 'deepseekharness',
        kind: 'normalized',
        contentType,
        refSeq: null,
        content,
      },
    ])
  }

  it('只统计 context_compaction 标记', () => {
    appendNormalized('user_prompt', JSON.stringify({ text: 'hi' }))
    appendNormalized('sdk_message', marker())
    // 非压缩的 system 消息不计
    appendNormalized('sdk_message', JSON.stringify({ type: 'system', subtype: 'init' }))
    appendNormalized('sdk_message', marker())
    expect(reader.countCompactions()).toBe(2)
  })

  it('count 查询命中部分索引，不扫全表', () => {
    appendNormalized('sdk_message', marker())
    const raw = new Database(dbPath, { readonly: true })
    const plan = raw
      .query(
        "EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM messages INDEXED BY idx_messages_compaction WHERE kind='normalized' AND contentType='sdk_message' AND json_extract(content,'$.subtype')='context_compaction'",
      )
      .all() as Array<{ detail: string }>
    raw.close()
    expect(plan.map((row) => row.detail).join(' ')).toContain('idx_messages_compaction')
  })

  it('老 store 无部分索引时 reader 仍能打开并计数（fallback，不抛 no such index）', () => {
    const oldPath = join(dir, 'old-schema.sqlite')
    const raw = new Database(oldPath)
    raw.exec(MESSAGES_TABLE_DDL)
    raw
      .prepare(
        'INSERT INTO messages (createdAt, runtimeType, kind, contentType, refSeq, content) VALUES (?,?,?,?,?,?)',
      )
      .run(Date.now(), 'deepseekharness', 'normalized', 'sdk_message', 1, marker())
    raw.close()

    const oldReader = new SessionMessageReader(1, oldPath)
    try {
      expect(oldReader.countCompactions()).toBe(1)
    } finally {
      oldReader.close()
    }
  })
})
