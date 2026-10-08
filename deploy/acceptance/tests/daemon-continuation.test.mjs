import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readContinuationFacts } from '../verifier/scenarios/daemon-continuation.mjs'

function makeStore(root, taskId, sessionId, rows) {
  const dir = join(root, 'tasks', String(taskId), 'sessions')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, sessionId + '.sqlite'))
  db.exec('CREATE TABLE messages (seq INTEGER PRIMARY KEY, kind TEXT, contentType TEXT, content TEXT)')
  const insert = db.prepare('INSERT INTO messages (seq, kind, contentType, content) VALUES (?, ?, ?, ?)')
  for (const row of rows) insert.run(row.seq, row.kind ?? 'raw', row.contentType, row.content)
  db.close()
}

test('dumps raw control facts and user prompts after the last SessionTerminated', () => {
  const root = mkdtempSync(join(tmpdir(), 'daemon-continuation-facts-'))
  try {
    makeStore(root, 7, 9, [
      { seq: 1, contentType: 'control_fact', content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }) },
      {
        seq: 2,
        contentType: 'control_fact',
        content: JSON.stringify({
          type: 'SessionTerminated',
          reason: 'closed',
          closeInfo: { closeCause: 'daemon_shutdown', status: 'turn-running' },
        }),
      },
      { seq: 3, contentType: 'user_prompt', content: JSON.stringify({ role: 'user', content: '系统提示：续跑' }) },
      { seq: 4, contentType: 'control_fact', content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }) },
      { seq: 5, contentType: 'sdk_message', content: JSON.stringify({ role: 'assistant' }) },
      { seq: 6, contentType: 'control_fact', content: JSON.stringify({ type: 'TurnEnded', outcome: 'completed', turnId: 1 }) },
    ])
    const lines = readContinuationFacts(root, 7, 9)
    assert.equal(lines.length, 3)
    assert.match(lines[0], /^3 user_prompt /)
    assert.match(lines[1], /^4 control_fact .*TurnStarted/)
    assert.match(lines[2], /^6 control_fact .*TurnEnded/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('returns nothing when the local daemon data dir is unavailable', () => {
  assert.deepEqual(readContinuationFacts(undefined, 7, 9), [])
  assert.deepEqual(readContinuationFacts('', 7, 9), [])
})
