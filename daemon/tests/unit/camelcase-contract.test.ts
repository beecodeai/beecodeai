import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { Methods } from '../../src/wire/methods'

it('publishes only camelCase retained Daemon method segments', () => {
  for (const group of Object.values(Methods)) {
    for (const method of Object.values(group)) {
      for (const segment of method.split('/'))
        expect(segment, method).toMatch(/^[a-z][A-Za-z0-9]*$/)
    }
  }
})

it('uses camelCase fresh checkpoint and Message Store identifiers', () => {
  const journal = JSON.parse(
    readFileSync(new URL('../../drizzle/meta/_journal.json', import.meta.url), 'utf8'),
  ) as { entries: Array<{ tag: string }> }
  expect(journal.entries.length).toBeGreaterThan(0)
  // 新库由整条迁移链建出来（基线 + 追加的增量），写法要按整条链校验：
  // 追加的 ALTER 里没有建表语句，只看链尾会把基线里的标识符口径漏掉。
  const checkpoint = journal.entries
    .map((entry) =>
      readFileSync(new URL(`../../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'),
    )
    .join('\n')
  const messageStore = readFileSync(
    new URL('../../src/session/message-store/schema.ts', import.meta.url),
    'utf8',
  )
  expect(checkpoint).toContain('sessionCheckpoints')
  expect(checkpoint).toContain('lastConsumedEventId')
  expect(messageStore).toContain('createdAt')
  expect(messageStore).toContain('contentType')
  expect(checkpoint).not.toMatch(/\b(?:session_checkpoints|session_id|last_consumed_event_id)\b/)
})
