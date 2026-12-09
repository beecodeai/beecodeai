import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryEntries, repos, taskEvents, tasks, teamMembers, users } from '../../src/db/schema.js'
import { deleteMemoryEntry, restoreMemoryEntry } from '../../src/services/memory-entry-manage.js'
import { MEMORY_SCOPE_CAPACITY_TOKENS } from '../../src/services/memory-entry-model.js'
import {
  getMemoryEntry,
  listMemoryEntries,
  renderSessionMemory,
} from '../../src/services/memory-entry-read.js'
import { recordMemoryEntry } from '../../src/services/memory-entry-record.js'
import { reviewMemoryEntry } from '../../src/services/memory-entry-review.js'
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
      account: 'owner@test',
      displayName: 'Owner',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: false,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 2,
      account: 'member@test',
      displayName: 'Member',
      status: 'active',
      passwordHash: 'x',
      isSuperAdmin: false,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 3,
      account: 'super@test',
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
    teamId: target.defaultTeamId,
    name: 'repo',
    repoType: 'git',
    createdAt: 1,
    updatedAt: 1,
  })
  await orm.insert(teamMembers).values({
    id: 1,
    teamId: target.defaultTeamId,
    userId: 2,
    createdAt: 1,
    updatedAt: 1,
  })
  const taskRows = []
  const eventRows = []
  for (let index = 0; index < 8; index += 1) {
    const taskId = 100 + index
    const executor = 10 + index * 2
    const reviewer = 11 + index * 2
    taskRows.push({
      id: taskId,
      repoId: 29,
      teamId: target.defaultTeamId,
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
      authorType: 'user',
      authorId: 1,
      content: COMMENT_1,
      createdAt: 1,
    })
    eventRows.push({
      id: 1002 + index * 100,
      taskId,
      type: 'comment',
      authorType: 'user',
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
    expect(await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })).toBe('')
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    expect(reviewed).toMatchObject({ kind: 'quote', status: 'unverified' })
    const rendered = await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })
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
    const rendered = await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })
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
  it('同一评论的不同原话可以各记一条 quote', async () => {
    const first = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: '不要过度设计',
      sourceText: '不要过度设计',
      background: 'b',
      exposition: 'r',
      scope: 'user',
    })
    const second = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: '做最小有效的设计',
      sourceText: '做最小有效的设计',
      background: 'b',
      exposition: 'r',
      scope: 'team',
    })
    expect(first.id).not.toBe(second.id)
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: first.id,
      action: 'accept',
    })
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: second.id,
      action: 'accept',
    })
    const rendered = await renderSessionMemory(orm(), {
      userId: 1,
      teamId: target.defaultTeamId,
    })
    expect(rendered).toContain('不要过度设计')
    expect(rendered).toContain('做最小有效的设计')
  })
  it('同一句原话重复提交返回已有草稿（幂等）', async () => {
    const params = {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      scope: 'user' as const,
    }
    const first = await recordMemoryEntry(orm(), params)
    const second = await recordMemoryEntry(orm(), params)
    expect(second).toEqual({ id: first.id, kind: 'quote', status: 'draft' })
    const list = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      kind: 'quote',
      status: 'all',
    })
    expect(list.map((item) => item.id)).toEqual([first.id])
  })
  it('同一句原话换内容明确拒绝', async () => {
    await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: '不要过度设计',
      sourceText: '不要过度设计',
      background: 'b',
      exposition: 'r',
      scope: 'user',
    })
    await expect(
      recordMemoryEntry(orm(), {
        author: agent(10, 100),
        actor: ACTOR_OWNER,
        eventId: 1001,
        content: '不要过度设计，做减法',
        sourceText: '不要过度设计',
        background: 'b',
        exposition: 'r',
        scope: 'user',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_EVENT_DUPLICATE' })
  })
  it('记错后遗忘，同一句原话可以重新记录', async () => {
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
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.status).toBe(
      'forgotten',
    )
    const again = await createQuote()
    expect(again.id).not.toBe(quote.id)
    expect(again.status).toBe('draft')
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
    const rendered = await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })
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
    const rendered = await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })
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
      teamId: target.defaultTeamId,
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
        author: { type: 'user', id: 2, taskId: null },
        actor: ACTOR_MEMBER,
        id: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await deleteMemoryEntry(orm(), {
      author: { type: 'user', id: 1, taskId: null },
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
  it('审批已删除条目返回 MEMORY_TARGET_GONE，其他任务仍按不存在处理', async () => {
    const quote = await createQuote()
    await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    await deleteMemoryEntry(orm(), {
      author: { type: 'user', id: 1, taskId: null },
      actor: ACTOR_OWNER,
      id: quote.id,
    })
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        id: quote.id,
        action: 'accept',
      }),
    ).rejects.toMatchObject({
      code: 'MEMORY_TARGET_GONE',
      message: `记忆 ${quote.id} 已删除，无法审批`,
    })
    // 其他任务的调用方保持改前的“不存在”语义，不暴露删除状态。
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(13, 101),
        actor: ACTOR_OWNER,
        id: quote.id,
        action: 'accept',
      }),
    ).rejects.toMatchObject({ code: 'ObjectNotFound' })
    // 真正不存在的条目仍由 data.objectId 给出 ID。
    await expect(
      reviewMemoryEntry(orm(), {
        author: agent(11, 100),
        actor: ACTOR_OWNER,
        id: 999_999,
        action: 'accept',
      }),
    ).rejects.toMatchObject({
      code: 'ObjectNotFound',
      data: { objectType: 'memory', objectId: '999999' },
    })
  })
})

describe('memoryEntries restore', () => {
  const OWNER_AUTHOR = { type: 'user' as const, id: 1, taskId: null }

  async function acceptQuote(taskIndex = 0) {
    const quote = await createQuote(taskIndex)
    await reviewMemoryEntry(orm(), {
      author: agent(11 + taskIndex * 2, 100 + taskIndex),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    return quote
  }

  async function addReinforce(parentId: number, taskIndex: number) {
    const reinforce = await recordMemoryEntry(orm(), {
      author: agent(10 + taskIndex * 2, 100 + taskIndex),
      actor: ACTOR_OWNER,
      eventId: 1001 + taskIndex * 100,
      content: REINFORCE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      reinforceId: parentId,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(11 + taskIndex * 2, 100 + taskIndex),
      actor: ACTOR_OWNER,
      id: reinforce.id,
      action: 'accept',
    })
    return reinforce
  }

  async function insertFilledQuote(input: {
    id: number
    tokenCount: number
    createdAt: number
    updatedAt: number
  }) {
    await orm()
      .insert(memoryEntries)
      .values({
        id: input.id,
        kind: 'quote',
        parentId: null,
        status: 'unverified',
        scope: 'user',
        teamId: null,
        userId: 1,
        content: `填充条目 ${input.id}`,
        background: '',
        exposition: '',
        tokenCount: input.tokenCount,
        sourceEventId: 9000 + input.id,
        sourceTaskId: 100,
        sourceText: COMMENT_2,
        sourceUserId: 1,
        createdAt: input.createdAt,
        updatedAt: input.updatedAt,
      })
  }

  it('恢复人工删除的 quote：清 deletedAt、状态与来源不变、重新注入', async () => {
    const quote = await acceptQuote()
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry).toMatchObject(
      { selfDeleted: true, deletedReason: 'manual' },
    )
    expect(
      await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId }),
    ).not.toContain(QUOTE_CONTENT)

    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id }),
    ).resolves.toMatchObject({ id: quote.id, kind: 'quote', status: 'unverified' })

    const detail = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(detail.entry).toMatchObject({
      deletedAt: null,
      selfDeleted: false,
      deletedReason: null,
      sourceEventId: 1001,
      status: 'unverified',
    })
    expect(await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })).toContain(
      QUOTE_CONTENT,
    )
  })

  it('恢复被容量淘汰的 quote：识别 evicted、撤回留痕、重新注入', async () => {
    await insertFilledQuote({
      id: 900,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS,
      createdAt: 1000,
      updatedAt: 1000,
    })
    await acceptQuote(1)

    const evicted = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 900 })
    expect(evicted.entry).toMatchObject({ selfDeleted: true, deletedReason: 'evicted' })

    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: 900 }),
    ).resolves.toMatchObject({ kind: 'quote', status: 'unverified' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 900 })).entry.deletedAt,
    ).toBeNull()

    const traces = await listMemoryEntries(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      parentId: 900,
      includeDeleted: true,
      status: 'all',
    })
    expect(traces).toHaveLength(1)
    expect(traces[0]?.deletedAt).not.toBeNull()
    expect(await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })).toContain(
      '填充条目 900',
    )
  })

  it('恢复强化：父 quote 从 unverified 回到 verified', async () => {
    const quote = await acceptQuote()
    const reinforce = await addReinforce(quote.id, 1)
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.status).toBe(
      'verified',
    )

    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })).entry,
    ).toMatchObject({ selfDeleted: true, deletedReason: 'manual' })
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.status).toBe(
      'unverified',
    )

    await expect(
      restoreMemoryEntry(orm(), {
        author: OWNER_AUTHOR,
        actor: ACTOR_OWNER,
        id: reinforce.id,
      }),
    ).resolves.toMatchObject({ kind: 'reinforce', status: 'active' })
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.status).toBe(
      'verified',
    )
  })

  it('草稿 / 已遗忘 / forgot 留痕不可恢复', async () => {
    const draft = await createQuote()
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: draft.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALID' })

    const forgotten = await acceptQuote(1)
    const forget = await recordMemoryEntry(orm(), {
      author: agent(14, 102),
      actor: ACTOR_OWNER,
      eventId: 1202,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: forgotten.id,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(15, 102),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: forgotten.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALID' })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: forget.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALID' })
  })

  it('同一句原话重新记录后，恢复旧 quote 被拒', async () => {
    const quote = await acceptQuote()
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })
    await createQuote()
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_EVENT_DUPLICATE' })
  })

  it('同一评论的不同原话重记后，删除的旧 quote 仍可恢复', async () => {
    const quote = await acceptQuote()
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })
    const second = await recordMemoryEntry(orm(), {
      author: agent(10, 100),
      actor: ACTOR_OWNER,
      eventId: 1001,
      content: '做最小有效的设计',
      sourceText: '做最小有效的设计',
      background: 'b',
      exposition: 'r',
      scope: 'user',
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id }),
    ).resolves.toMatchObject({ id: quote.id, kind: 'quote', status: 'unverified' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).entry.deletedAt,
    ).toBeNull()
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: second.id })).entry.deletedAt,
    ).toBeNull()
  })

  it('恢复强化时 child_event 覆盖 forgot 留痕', async () => {
    const quote = await acceptQuote()
    const reinforce = await addReinforce(quote.id, 1)
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id })
    await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      forgetId: quote.id,
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_EVENT_DUPLICATE' })
  })

  it('同父条同任务的 forgotten 强化不挡恢复；deletedChildren 暴露已删强化', async () => {
    const quote = await acceptQuote()
    const first = await addReinforce(quote.id, 1)
    await addReinforce(quote.id, 2)
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: first.id })

    const before = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(before.entry.status).toBe('verified')
    expect(before.deletedChildren.map((child) => child.id)).toEqual([first.id])

    await orm().insert(memoryEntries).values({
      kind: 'reinforce',
      parentId: quote.id,
      status: 'forgotten',
      scope: 'user',
      teamId: null,
      userId: 1,
      content: '已撤回强化',
      background: '',
      exposition: '',
      tokenCount: 1,
      sourceEventId: 9999,
      sourceTaskId: 101,
      sourceText: COMMENT_2,
      sourceUserId: 1,
      createdAt: 1,
      updatedAt: 1,
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: first.id }),
    ).resolves.toMatchObject({ status: 'active' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })).deletedChildren,
    ).toEqual([])
  })

  it('父条不可用时强化不能恢复，且优先于幂等', async () => {
    const quote = await acceptQuote()
    const reinforce = await addReinforce(quote.id, 1)
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })

    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_GONE' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })).entry,
    ).toMatchObject({ selfDeleted: false, deletedReason: 'parent-deleted' })

    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_GONE' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })).entry,
    ).toMatchObject({ selfDeleted: true, deletedReason: 'parent-deleted' })
  })

  it('父条已遗忘时强化不能恢复', async () => {
    const quote = await acceptQuote()
    const reinforce = await addReinforce(quote.id, 1)
    const forget = await recordMemoryEntry(orm(), {
      author: agent(14, 102),
      actor: ACTOR_OWNER,
      eventId: 1202,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: quote.id,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(15, 102),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_GONE' })
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })).entry,
    ).toMatchObject({ selfDeleted: false, deletedReason: 'parent-forgotten' })
  })

  it('父条已遗忘且已删除时遗忘优先，子条与父条都不能恢复', async () => {
    const quote = await acceptQuote()
    const reinforce = await addReinforce(quote.id, 1)
    const forget = await recordMemoryEntry(orm(), {
      author: agent(14, 102),
      actor: ACTOR_OWNER,
      eventId: 1202,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: quote.id,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(15, 102),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    // 允许删除 forgotten quote；此时父条同时是 forgotten + deleted
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })

    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: reinforce.id })).entry,
    ).toMatchObject({ selfDeleted: false, deletedReason: 'parent-forgotten' })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: reinforce.id }),
    ).rejects.toMatchObject({
      code: 'MEMORY_TARGET_GONE',
      message: '所属记忆已被遗忘，无法恢复',
    })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id }),
    ).rejects.toMatchObject({ code: 'MEMORY_TARGET_INVALID' })
  })

  it('遗忘父条时 active 子条级联 forgotten；已删除的子条保持删除、仍可恢复', async () => {
    const quote = await acceptQuote()
    const active = await addReinforce(quote.id, 1)
    const removed = await addReinforce(quote.id, 2)
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: removed.id })
    const forget = await recordMemoryEntry(orm(), {
      author: agent(14, 102),
      actor: ACTOR_OWNER,
      eventId: 1202,
      content: FORGET_CONTENT,
      sourceText: COMMENT_2,
      background: 'b',
      exposition: 'r',
      forgetId: quote.id,
    })
    await reviewMemoryEntry(orm(), {
      author: agent(15, 102),
      actor: ACTOR_OWNER,
      id: forget.id,
      action: 'accept',
    })
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: active.id })).entry.status).toBe(
      'forgotten',
    )
    const removedAfter = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: removed.id })
    expect(removedAfter.entry.status).toBe('active')
    expect(removedAfter.entry.deletedAt).not.toBeNull()
  })

  it('删除父条不动子条：子条留在库里，恢复父条后一起回来', async () => {
    const quote = await acceptQuote()
    const child = await addReinforce(quote.id, 1)
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })
    const childAfter = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: child.id })
    expect(childAfter.entry.status).toBe('active')
    expect(childAfter.entry.selfDeleted).toBe(false)
    expect(childAfter.entry.deletedReason).toBe('parent-deleted')
    await restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })
    const parent = await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: quote.id })
    expect(parent.entry.deletedAt).toBeNull()
    expect(parent.entry.reinforceCount).toBe(1)
  })

  it('普通 Agent 可恢复容量淘汰的 quote', async () => {
    await insertFilledQuote({
      id: 901,
      tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS,
      createdAt: 1000,
      updatedAt: 1000,
    })
    await acceptQuote(1)
    expect((await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: 901 })).entry.deletedReason).toBe(
      'evicted',
    )

    await expect(
      restoreMemoryEntry(orm(), { author: agent(10, 100), actor: ACTOR_OWNER, id: 901 }),
    ).resolves.toMatchObject({ id: 901, kind: 'quote', status: 'unverified' })
  })

  it('人工删除的记忆仍需负责人 / 超级管理员，重复恢复幂等', async () => {
    const quote = await acceptQuote()
    await deleteMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id })

    await expect(
      restoreMemoryEntry(orm(), {
        author: { type: 'user', id: 2, taskId: null },
        actor: ACTOR_MEMBER,
        id: quote.id,
      }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
    await expect(
      restoreMemoryEntry(orm(), { author: agent(10, 100), actor: ACTOR_OWNER, id: quote.id }),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })

    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_SUPER, id: quote.id }),
    ).resolves.toMatchObject({ status: 'unverified' })
    await expect(
      restoreMemoryEntry(orm(), { author: OWNER_AUTHOR, actor: ACTOR_OWNER, id: quote.id }),
    ).resolves.toMatchObject({ status: 'unverified' })
  })

  it('淘汰按 updatedAt：刚恢复的条目不先被淘汰', async () => {
    await insertFilledQuote({ id: 910, tokenCount: 8000, createdAt: 5000, updatedAt: 1000 })
    await insertFilledQuote({ id: 911, tokenCount: 8000, createdAt: 1000, updatedAt: 2000 })
    const fresh = await createQuote()
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(11, 100),
      actor: ACTOR_OWNER,
      id: fresh.id,
      action: 'accept',
    })
    expect(reviewed.evicted.map((entry) => entry.id)).toEqual([910])
  })
})

describe('team capacity', () => {
  it('团队池跨库共享 16k：accept 触发淘汰，恢复后重新注入', async () => {
    const [filled] = await orm()
      .insert(memoryEntries)
      .values({
        kind: 'quote',
        parentId: null,
        status: 'unverified',
        scope: 'team',
        teamId: target.defaultTeamId,
        userId: null,
        content: '团队填充条目',
        background: '',
        exposition: '',
        tokenCount: MEMORY_SCOPE_CAPACITY_TOKENS,
        sourceEventId: 9901,
        sourceTaskId: 100,
        sourceText: COMMENT_2,
        sourceUserId: 1,
        createdAt: 1000,
        updatedAt: 1000,
      })
      .returning({ id: memoryEntries.id })
    if (!filled) throw new Error('missing filled memory')
    const quote = await recordMemoryEntry(orm(), {
      author: agent(12, 101),
      actor: ACTOR_OWNER,
      eventId: 1101,
      content: QUOTE_CONTENT,
      sourceText: COMMENT_1,
      background: 'b',
      exposition: 'r',
      scope: 'team',
    })
    const reviewed = await reviewMemoryEntry(orm(), {
      author: agent(13, 101),
      actor: ACTOR_OWNER,
      id: quote.id,
      action: 'accept',
    })
    expect(reviewed.evicted.map((entry) => entry.id)).toContain(Number(filled.id))
    expect(
      (await getMemoryEntry(orm(), { actor: ACTOR_OWNER, id: Number(filled.id) })).entry,
    ).toMatchObject({ deletedReason: 'evicted' })

    await expect(
      restoreMemoryEntry(orm(), {
        author: { type: 'user', id: 1, taskId: null },
        actor: ACTOR_OWNER,
        id: Number(filled.id),
      }),
    ).resolves.toMatchObject({ kind: 'quote', status: 'unverified' })
    expect(await renderSessionMemory(orm(), { userId: 1, teamId: target.defaultTeamId })).toContain(
      '团队填充条目',
    )
  })
})
