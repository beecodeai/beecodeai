import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repoMembers, repos, taskEvents, tasks, users } from '../../src/db/schema.js'
import {
  deleteMemoryEntry,
  getMemoryEntry,
  listMemoryEntries,
  recordMemoryEntry,
  renderSessionMemory,
  reviewMemoryEntry,
} from '../../src/services/memory-entries.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase
const ACTOR_OWNER = { userId: 1, isSuperAdmin: false }
const ACTOR_MEMBER = { userId: 2, isSuperAdmin: false }
const ACTOR_SUPER = { userId: 3, isSuperAdmin: true }
const COMMENT_1 = '不要过度设计，从用户角度、业务场景和需求考虑，做最小有效的设计。'
const COMMENT_2 = '校验不要放在多个地方，收拢到服务端一处。'
function agent(id: number, taskId: number) {
  return { type: 'agent' as const, id, taskId }
}
const QUOTE_CONTENT = '不要过度设计：从用户角度、业务场景和需求考虑，做最小有效'
const REINFORCE_CONTENT = QUOTE_CONTENT
const FORGET_CONTENT = COMMENT_2

async function seed() {
  const orm = target.database.orm
  await orm.insert(users).values([
    {
      id: 1,
      email: 'owner@test',
      displayName: 'Owner',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: false,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      email: 'member@test',
      displayName: 'Member',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: false,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 3,
      email: 'super@test',
      displayName: 'Super',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: true,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  await orm.insert(repos).values({
    id: 29,
    ownerUserId: 1,
    name: 'repo',
    repoType: 'empty',
    agentIds: [],
    createdAt: 1,
    updatedAt: 1,
  })
  await orm
    .insert(repoMembers)
    .values({ id: 1, repoId: 29, userId: 2, role: 'member', createdAt: 1, updatedAt: 1 })
  const taskRows = []
  const eventRows = []
  for (let index = 0; index < 8; index += 1) {
    const taskId = 100 + index
    const executor = 10 + index * 2
    const reviewer = 11 + index * 2
    taskRows.push({
      id: taskId,
      repoId: 29,
      title: `task ${taskId}`,
      status: 'open',
      agentIds: [executor, reviewer],
      executorAgentId: executor,
      reviewerAgentId: reviewer,
      ownerUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    eventRows.push({
      id: 1001 + index * 100,
      taskId,
      type: 'comment',
      authorType: 'human',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    })
    eventRows.push({
      id: 1002 + index * 100,
      taskId,
      type: 'comment',
      authorType: 'human',
      authorId: 1,
      content: COMMENT_2,
      createdAt: 1,
    })
  }
  await orm.insert(tasks).values(taskRows)
  await orm.insert(taskEvents).values(eventRows)
  await target.syncIdentities()
}
beforeEach(async () => {
  target = await openTestDatabase('memory_entries')
  await seed()
})
afterEach(async () => {
  await target.cleanup()
})
function orm() {
  return target.database.orm
}
async function createQuote(taskIndex = 0) {
  const taskId = 100 + taskIndex
  const eventId = 1001 + taskIndex * 100
  return recordMemoryEntry(orm(), {
    author: agent(10 + taskIndex * 2, taskId),
    actor: ACTOR_OWNER,
    eventId,
    content: QUOTE_CONTENT,
    sourceText: COMMENT_1,
    background: '背景',
    exposition: '理由',
    scope: 'user',
  })
}

describe('memoryEntries record/review', () => {
  it('新建落 draft、不注入；accept 后 unverified 才注入', async () => {
    const quote = await createQuote()
    expect(quote).toMatchObject({ kind: 'quote', status: 'draft' })
    expect(await renderSessionMemory(orm(), { userId: 1, repoId: 29 })).toBe('')
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    expect(reviewed).toMatchObject({ kind: 'quote', status: 'unverified' })
    const rendered = await renderSessionMemory(orm(), { userId: 1, repoId: 29 })
    expect(rendered).toContain(QUOTE_CONTENT)
    expect(rendered).toContain('unverified')
    expect(rendered).toContain('memory_scope scope=')
  })
  it('注入不做转义：正文里的 & 与 < 原样出现', async () => {
    const quote = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: '不要过度设计：从用户角度、业务场景和需求考虑，做最小有效 & <注意>',
      sourceText: COMMENT_1,
      background: '背景',
      exposition: '理由',
      scope: 'user',
    })
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const rendered = await renderSessionMemory(orm(), { userId: 1, repoId: 29 })
    expect(rendered).toContain('做最小有效 & <注意>')
    expect(rendered).not.toContain('&amp;')
    expect(rendered).not.toContain('&lt;')
  })
  it('来源必须是人类评论且逐字子串；相似度过低拒绝', async () => {
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(10, 100),
        actor: ACTOR_OWNER,
        eventId: 1001,
        content: 'x',
        sourceText: '不存在于评论里',
        background: 'b',
        exposition: 'r',
        scope: 'user',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SOURCE_NOT_VERBATIM' })
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(10, 100),
        actor: ACTOR_OWNER,
        eventId: 1001,
        content: '完全无关的另一句话',
        sourceText: COMMENT_1,
        background: 'b',
        exposition: 'r',
        scope: 'user',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SIMILARITY_LOW' })
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(10, 100),
        actor: ACTOR_OWNER,
        eventId: 1001,
        content: QUOTE_CONTENT,
        sourceText: COMMENT_1,
        background: 'b',
        exposition: 'r',
      }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
  it('同一事件只能产一条 quote', async () => {
    await createQuote()
    await expect(createQuote()).rejects.toMatchObject({ code: 'MEMORY_EVENT_DUPLICATE' })
  })
  it('跨任务强化：accept 升 verified 并注入；同任务自强化拒绝', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: REINFORCE_CONTENT,
      sourceText: COMMENT_1,
      background: '新情境',
      exposition: '再次确认',
      reinforceId: quote.id,
    })
    expect(reinforce).toMatchObject({ kind: 'reinforce', status: 'draft' })
    const accepted = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    expect(accepted).toMatchObject({ kind: 'reinforce', status: 'active' })
    const entry = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(entry.entry.status).toBe('verified')
    expect(entry.entry.reinforceCount).toBe(1)
    const rendered = await renderSessionMemory(orm(), { userId: 1, repoId: 29 })
    expect(rendered).toContain('verified')
    expect(rendered).toContain('再次确认')
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(10, 100),
        actor: ACTOR_OWNER,
        eventId: 1002,
        content: FORGET_CONTENT,
        sourceText: COMMENT_2,
        background: 'b',
        exposition: 'r',
        reinforceId: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SELF_REINFORCE' })
  })
  it('遗忘强化：accept 后该强化 forgotten、父记忆退回 unverified', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: REINFORCE_CONTENT,
      sourceText: COMMENT_1,
      background: '新情境',
      exposition: '再次确认',
      reinforceId: quote.id,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    const forget = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1002,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: '撤回',
      exposition: '不再成立',
      forgetId: reinforce.id,
    })
    const accepted = await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    expect(accepted).toMatchObject({ kind: 'forgot', status: 'active' })
    const after = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(after.entry.status).toBe('unverified')
    expect(after.entry.reinforceCount).toBe(0)
    const rendered = await renderSessionMemory(orm(), { userId: 1, repoId: 29 })
    expect(rendered).not.toContain('再次确认')
  })
  it('每条记忆最多 5 条强化，第 6 条 accept 拒绝', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const creates = []
    for (let index = 1; index <= 6; index += 1) {
      creates.push(
        recordMemoryEntry(orm(), {
          author: agent(10 + index * 2, 100 + index),
          actor: ACTOR_OWNER,
          eventId: 1001 + index * 100,
          content: REINFORCE_CONTENT,
          sourceText: COMMENT_1,
          background: '新情境',
          exposition: '再次确认',
          reinforceId: quote.id,
        }),
      )
    }
    const rows = await Promise.all(creates)
    for (let index = 0; index < 5; index += 1) {
      const row = rows[index] as { id: number }
      await reviewMemoryEntry(orm(), {
        author: agent(11 + (index + 1) * 2, 101 + index),
        actor: ACTOR_OWNER,
        id: row.id,
        action: 'accept',
      })
    }
    const sixth = rows[5] as { id: number }
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(23, 106),
        actor: ACTOR_OWNER,
        id: sixth.id,
        action: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_REINFORCE_LIMIT' })
  })
  it('强化 / 遗忘也只能由任务 executor 写，其他成员被拒', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        eventId: 1002,
        content: FORGET_CONTENT,
        sourceText: COMMENT_2,
        background: 'b',
        exposition: 'r',
        reinforceId: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        eventId: 1002,
        content: FORGET_CONTENT,
        sourceText: COMMENT_2,
        background: 'b',
        exposition: 'r',
        forgetId: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })
})

describe('memoryEntries list/get/delete', () => {
  it('list 默认只返回生效 quote；kind=all / parent 可取子条', async () => {
    const quote = await createQuote()
    const draftList = await listMemoryEntries(orm(), { author: agent(10, 100), actor: ACTOR_OWNER })
    expect(draftList).toHaveLength(0)
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const list = await listMemoryEntries(orm(), { author: agent(10, 100), actor: ACTOR_OWNER })
    expect(list.map((item) => item.id)).toEqual([quote.id])
    expect(list[0]?.scope).toBe('user')
    const all = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      kind: 'all',
      status: 'all',
    })
    expect(all.length).toBeGreaterThanOrEqual(1)
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: REINFORCE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: quote.id,
    })
    const childrenDefault = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      parentId: quote.id,
    })
    expect(childrenDefault.map((item) => item.id)).toEqual([reinforce.id])
    const children = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      parentId: quote.id,
      status: 'all',
    })
    expect(children.map((item) => item.id)).toEqual([reinforce.id])
    const byRepo = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      repoId: 29,
      actor: ACTOR_OWNER,
    })
    expect(byRepo).toHaveLength(0)
  })
  it('get 支持任意 kind；list --kind reinforce 可取回', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: REINFORCE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: quote.id,
    })
    const detail = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })
    expect(detail.entry.kind).toBe('reinforce')
    expect(detail.parent).toMatchObject({ id: quote.id, kind: 'quote' })
    expect(detail.source.eventId).toBe(1101)
    const reinforces = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      kind: 'reinforce',
      status: 'all',
    })
    expect(reinforces.map((item) => item.id)).toEqual([reinforce.id])
  })
  it('quote / reinforce 可删；forgot 不可删；删除后来源可重新提炼', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    const forget = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1002,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: quote.id,
    })
    await expect(
      deleteMemoryEntry(orm(), { author: agent(10, 100), actor: ACTOR_OWNER, id: forget.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_DELETABLE' })
    await deleteMemoryEntry(orm(), { author: agent(10, 100), actor: ACTOR_SUPER, id: quote.id })
    const deleted = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(deleted.entry.deletedAt).not.toBeNull()
    const again = await createQuote()
    expect(again.status).toBe('draft')
  })
  it('人类按 scope 权限删除：用户级本人可删、非本人被拒', async () => {
    const quote = await createQuote()
    await expect(
      deleteMemoryEntry(orm(), {
        author: { type: 'human', id: 2, taskId: null },
        actor: ACTOR_MEMBER,
        id: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await deleteMemoryEntry(orm(), {
      author: { type: 'human', id: 1, taskId: null },
      actor: ACTOR_OWNER,
      id: quote.id,
    })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.deletedAt,
    ).not.toBeNull()
  })
  it('reject 等于软删除，且非本任务 reviewer 不能审', async () => {
    const quote = await createQuote()
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(13, 101),
        actor: ACTOR_OWNER,
        id: quote.id,
        action: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_YOUR_TASK' })
    const rejected = await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'reject',
    })
    expect(rejected).toMatchObject({ deleted: true })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.deletedAt,
    ).not.toBeNull()
  })
})
