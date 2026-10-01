import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { taskEvents } from '../../src/db/schema.js'
import { applyCanonImport, type CanonFile, planCanonImport } from '../../src/import-memory-canon.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
const SOURCE = '不要过度设计，从用户角度、业务场景和需求考虑，做最小有效的设计。'
const SOURCE_B = '校验不要放在多个地方，收拢到服务端一处。'
beforeEach(async () => {
  target = await openTestDatabase('import_canon')
  await target.database.orm.insert(taskEvents).values([
    {
      id: 5001,
      taskId: 100,
      type: 'comment',
      authorType: 'human',
      authorId: 1,
      content: SOURCE,
      createdAt: 1,
    },
    {
      id: 5002,
      taskId: 100,
      type: 'comment',
      authorType: 'human',
      authorId: 1,
      content: SOURCE_B,
      createdAt: 1,
    },
  ])
  await target.syncIdentities()
})
afterEach(async () => {
  await target.cleanup()
})
const canon: CanonFile = {
  entries: [
    {
      seq: 1,
      scope: 'user',
      quoteEventId: 5001,
      sourceTexts: [SOURCE],
      content: '不要过度设计，做最小有效',
      background: 'b1',
      rationale: 'r1',
      similarity: 0.9,
      needsReview: false,
    },
    {
      seq: 2,
      scope: 'user',
      quoteEventId: 5002,
      sourceTexts: ['这句不在评论里'],
      content: '不存在的原话',
      background: 'b2',
      exposition: 'r2',
      similarity: 0.8,
      needsReview: false,
    },
    {
      seq: 3,
      scope: 'repo',
      quoteEventId: 5002,
      sourceTexts: [SOURCE_B],
      content: '校验只放一处',
      background: 'b3',
      exposition: 'r3',
      similarity: 0.639,
      needsReview: true,
    },
  ],
}
describe('import-memory-canon', () => {
  it('plans inserts and flags skipped/needsReview without validation', async () => {
    const plan = await planCanonImport(target.database.orm, canon, { userId: 1, repoId: 29 })
    expect(plan.entries).toBe(3)
    expect(plan.inserts.map((item) => item.seq)).toEqual([1, 3])
    expect(plan.skipped.map((item) => item.seq)).toEqual([2])
    expect(plan.needsReview.map((item) => item.seq)).toEqual([3])
    expect(plan.inserts[0]?.tokenCount).toBeGreaterThan(0)
    // 兼容旧种子的 rationale key 与新种子的 exposition key
    expect(plan.inserts[0]?.exposition).toBe('r1')
    expect(plan.inserts[1]?.exposition).toBe('r3')
  })
  it('applies as unverified quotes and is idempotent by source event', async () => {
    const plan = await planCanonImport(target.database.orm, canon, { userId: 1, repoId: 29 })
    const inserted = await applyCanonImport(target.database.orm, plan, { userId: 1, repoId: 29 })
    expect(inserted).toBe(2)
    const again = await planCanonImport(target.database.orm, canon, { userId: 1, repoId: 29 })
    expect(again.inserts).toEqual([])
    expect(again.skipped.map((item) => item.seq).sort()).toEqual([1, 2, 3])
  })
})
