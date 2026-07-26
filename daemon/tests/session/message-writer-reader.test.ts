/**
 * Cross-process-safe Message Writer/Reader boundary.
 *
 * These tests deliberately use real SQLite files and leases: mock objects
 * cannot prove the process-visible ownership contract.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'

const directories: string[] = []

function messagePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'message-writer-reader-'))
  directories.push(directory)
  return join(directory, 'messages.sqlite')
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('SessionMessageWriter and SessionMessageReader', () => {
  it('reader never creates a missing database or its parent directory', () => {
    const dbPath = join(tmpdir(), `missing-reader-${Date.now()}`, 'messages.sqlite')

    expect(() => new SessionMessageReader('session-1', dbPath)).toThrow()
    expect(existsSync(dbPath)).toBe(false)
    expect(existsSync(join(dbPath, '..'))).toBe(false)
  })

  it('refuses a second writer while the first writer owns the lease', () => {
    const dbPath = messagePath()
    const first = new SessionMessageWriter('session-1', dbPath)

    expect(() => new SessionMessageWriter('session-1', dbPath)).toThrow(/lease/i)

    first.close()
  })

  it('makes committed rows visible through an independent readonly reader', () => {
    const dbPath = messagePath()
    const writer = new SessionMessageWriter('session-1', dbPath)
    const reader = new SessionMessageReader('session-1', dbPath)

    const committed = writer.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'sdk_message',
        refSeq: null,
        content: JSON.stringify({ type: 'assistant' }),
      },
      [
        {
          runtimeType: 'claude',
          kind: 'normalized',
          contentType: 'sdk_message',
          refSeq: null,
          content: JSON.stringify({ type: 'assistant' }),
        },
      ],
    )

    expect(reader.maxSeq()).toBe(committed.committedThrough)
    expect(reader.listAfter(0, committed.committedThrough).map((row) => row.seq)).toEqual([1, 2])

    reader.close()
    writer.close()
  })
})
