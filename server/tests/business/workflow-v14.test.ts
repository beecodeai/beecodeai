import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let server: Server
let base: string
let target: OpenTestDatabase
let deps: ServerDependencies
let humanToken: string
let humanId: number
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workflow-v14-'))
  target = await openTestDatabase('workflow_v14')
  humanToken = await seedHumanSession(target.database, 'workflow-v14')
  humanId = Number((await target.one('SELECT "id" FROM "users" ORDER BY "id" LIMIT 1'))?.id)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Agent 1$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo 1$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,$$Task$$,$$open$$,$$[1]$$::jsonb,1,1,$$developing$$,false,1,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1)',
  )
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir: join(root, 'attachments'),
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app, deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = 'http://127.0.0.1:' + address.port
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function rpc(method: string, params: unknown) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpcAs(sessionId: number, method: string, params: unknown) {
  const response = await fetch(base + '/api/' + method, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Computer ' + computerToken,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function agentRpc(method: string, params: unknown) {
  return agentRpcAs(1, method, params)
}

async function setStage(stage: string) {
  await target.client.query('UPDATE "tasks" SET "workflowStage"=$1 WHERE "id"=1', [stage])
}

async function stage(): Promise<string> {
  const row = await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=1')
  return String(row.workflowStage)
}

function mentionUser(id: number): string {
  return `[@User](mention://user/${id})`
}

/** 用户先说话：Agent 的回复评论要锚在一条用户消息上。 */
async function userSays(content: string): Promise<number> {
  const result = await rpc('comment/create', { taskId: 1, content })
  expect(result.response.status).toBe(200)
  return Number(result.body.id)
}

/** 给任务 1 传一个真实附件，拿它的正文引用（mention://attachment/...）。 */
async function uploadTaskAttachment(): Promise<string> {
  const form = new FormData()
  form.set('file', new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' }))
  form.set('taskId', '1')
  const response = await fetch(base + '/api/attachment/upload', {
    method: 'POST',
    headers: humanHeaders(humanToken),
    body: form,
  })
  expect(response.status).toBe(200)
  const body = (await response.json()) as { attachmentRef: string }
  return body.attachmentRef
}

/** 发卡；用 attachmentRefs 越过卡附件机械校验（本测试只关心状态机）。 */
async function postCard(action: 'proposal' | 'acceptance'): Promise<number> {
  const result = await agentRpc('comment/create', {
    taskId: 1,
    content: `${action === 'proposal' ? '提案正文' : '验收正文'} ${mentionUser(humanId)}`,
    workflowAction: action,
    attachmentRefs: ['mention://attachment/1.md'],
  })
  expect(result.response.status).toBe(200)
  return Number(result.body.id)
}

function acceptAs(sessionId: number, targetId: number) {
  return agentRpcAs(sessionId, 'comment/create', {
    taskId: 1,
    content: '',
    workflowAction: 'accept',
    reactionToEventId: targetId,
  })
}

function accept(targetId: number) {
  return acceptAs(1, targetId)
}

function reviewerReject(targetId: number) {
  return agentRpc('comment/create', {
    taskId: 1,
    content: '需要修改',
    workflowAction: 'reject',
    reactionToEventId: targetId,
  })
}

function ownerAction(action: string) {
  return rpc('comment/create', { taskId: 1, content: '', workflowAction: action })
}

describe('v14 阶段转移', () => {
  it('accept proposal：discussing 不变；developing / acceptance → discussing', async () => {
    for (const initial of ['discussing', 'developing', 'acceptance'] as const) {
      await setStage(initial)
      const id = await postCard('proposal')
      expect((await accept(id)).response.status).toBe(200)
      expect(await stage()).toBe('discussing')
    }
  })

  it('accept 只返回事实指针，不返回 reviewed / reviewedEventId 投影', async () => {
    await setStage('discussing')
    const id = await postCard('proposal')
    const accepted = await accept(id)
    expect(accepted.response.status).toBe(200)
    expect(accepted.body.reactionToEventId).toBe(id)
    expect(accepted.body.reactionToWorkflowAction).toBe('proposal')
    expect(accepted.body).not.toHaveProperty('reviewedEventId')

    const events = await agentRpc('task/getEvents', { taskId: 1 })
    expect(events.response.status).toBe(200)
    for (const item of events.body.items as Array<Record<string, unknown>>) {
      expect(item).not.toHaveProperty('reviewed')
    }
  })

  it('accept acceptance：developing → acceptance；验收阶段重发后仍 acceptance', async () => {
    await setStage('developing')
    const first = await postCard('acceptance')
    expect((await accept(first)).response.status).toBe(200)
    expect(await stage()).toBe('acceptance')

    // 验收阶段重发 acceptance：发起允许，accept 后仍 acceptance。
    const second = await postCard('acceptance')
    expect((await accept(second)).response.status).toBe(200)
    expect(await stage()).toBe('acceptance')
  })

  it('reviewer reject proposal：discussing / developing / acceptance 都允许且阶段不变', async () => {
    for (const initial of ['discussing', 'developing', 'acceptance'] as const) {
      await setStage(initial)
      const id = await postCard('proposal')
      expect((await reviewerReject(id)).response.status).toBe(200)
      expect(await stage()).toBe(initial)
    }
  })

  it('reviewer reject acceptance：验收 → 实施；实施 → 不变', async () => {
    await setStage('acceptance')
    const inAcceptance = await postCard('acceptance')
    expect((await reviewerReject(inAcceptance)).response.status).toBe(200)
    expect(await stage()).toBe('developing')

    await setStage('developing')
    const inDeveloping = await postCard('acceptance')
    expect((await reviewerReject(inDeveloping)).response.status).toBe(200)
    expect(await stage()).toBe('developing')
  })

  it('先 accept 验收卡再 reject 同一张：验收 → 实施', async () => {
    await setStage('developing')
    const id = await postCard('acceptance')
    expect((await accept(id)).response.status).toBe(200)
    expect(await stage()).toBe('acceptance')
    expect((await reviewerReject(id)).response.status).toBe(200)
    expect(await stage()).toBe('developing')
  })

  it('owner reject：discussing / developing 409；acceptance → developing', async () => {
    for (const initial of ['discussing', 'developing'] as const) {
      await setStage(initial)
      expect((await ownerAction('reject')).response.status).toBe(409)
      expect(await stage()).toBe(initial)
    }
    await setStage('acceptance')
    expect((await ownerAction('reject')).response.status).toBe(200)
    expect(await stage()).toBe('developing')
  })

  it('owner confirm：developing 409；discussing → developing；acceptance → done', async () => {
    await setStage('developing')
    expect((await ownerAction('confirm')).response.status).toBe(409)

    await setStage('discussing')
    expect((await ownerAction('confirm')).response.status).toBe(200)
    expect(await stage()).toBe('developing')

    await setStage('acceptance')
    expect((await ownerAction('confirm')).response.status).toBe(200)
    expect(await stage()).toBe('done')
  })

  it('提案 / 验收只带图片附件 → 400', async () => {
    await setStage('discussing')
    const proposal = await agentRpc('comment/create', {
      taskId: 1,
      content: `提案正文 ${mentionUser(humanId)}`,
      workflowAction: 'proposal',
      attachmentRefs: ['mention://attachment/1.png'],
    })
    expect(proposal.response.status).toBe(400)
    expect(proposal.body.message).toBe('提案/验收必须带 Markdown（.md）文档附件')

    await setStage('developing')
    const acceptance = await agentRpc('comment/create', {
      taskId: 1,
      content: `验收正文 ${mentionUser(humanId)}`,
      workflowAction: 'acceptance',
      attachmentRefs: ['mention://attachment/1.png'],
    })
    expect(acceptance.response.status).toBe(400)
    expect(acceptance.body.message).toBe('提案/验收必须带 Markdown（.md）文档附件')
  })

  it('end：acceptance 409；discussing / developing → done', async () => {
    await setStage('acceptance')
    expect((await ownerAction('end')).response.status).toBe(409)
    for (const initial of ['discussing', 'developing'] as const) {
      await setStage(initial)
      expect((await ownerAction('end')).response.status).toBe(200)
      expect(await stage()).toBe('done')
    }
  })
})

describe('v15 审查门禁', () => {
  it('讨论阶段发验收卡仍然 409', async () => {
    await setStage('discussing')
    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: `验收正文 ${mentionUser(humanId)}`,
      workflowAction: 'acceptance',
      attachmentRefs: ['mention://attachment/1.md'],
    })
    expect(result.response.status).toBe(409)
    expect(result.body.code).toBe('InvalidWorkflowTransition')
    expect(await stage()).toBe('discussing')
  })

  it('讨论阶段审旧验收卡：accept / reviewer reject 都 409，且不留审查事件', async () => {
    await setStage('acceptance')
    const card = await postCard('acceptance')
    await setStage('discussing')

    for (const review of [accept, reviewerReject]) {
      const result = await review(card)
      expect(result.response.status).toBe(409)
      expect(result.body.code).toBe('InvalidWorkflowTransition')
      expect(await stage()).toBe('discussing')
    }

    const row = await target.one(
      'SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=1 AND "reactionToEventId"=$1',
      [card],
    )
    expect(Number(row?.n)).toBe(0)
  })

  it('done 阶段审旧提案卡 / 旧验收卡：accept / reviewer reject 都 409', async () => {
    await setStage('acceptance')
    const acceptanceCard = await postCard('acceptance')
    await setStage('discussing')
    const proposalCard = await postCard('proposal')
    await setStage('done')

    for (const card of [acceptanceCard, proposalCard]) {
      for (const review of [accept, reviewerReject]) {
        const result = await review(card)
        expect(result.response.status).toBe(409)
        expect(result.body.code).toBe('InvalidWorkflowTransition')
        expect(await stage()).toBe('done')
      }
    }
  })
})

describe('呈报收件人校验', () => {
  it('提案 / 验收不 @ 用户 → 400', async () => {
    for (const action of ['proposal', 'acceptance'] as const) {
      const result = await agentRpc('comment/create', {
        taskId: 1,
        content: `${action === 'proposal' ? '提案' : '验收'}正文`,
        workflowAction: action,
        attachmentRefs: ['mention://attachment/1.md'],
      })
      expect(result.response.status).toBe(400)
      expect(result.body.message).toBe('提案/验收必须 @ 用户')
    }
  })

  it('普通汇报不强制 @ 用户', async () => {
    const result = await agentRpc('comment/create', { taskId: 1, content: '汇报' })
    expect(result.response.status).toBe(200)
  })
})

describe('呈报审查门禁', () => {
  it('accept 普通评论 → 400', async () => {
    const plain = await agentRpc('comment/create', { taskId: 1, content: '普通评论' })
    expect(plain.response.status).toBe(200)

    const result = await accept(Number(plain.body.id))
    expect(result.response.status).toBe(400)
    expect(result.body.message).toBe('审查对象必须是呈报：提案、验收或 @ 用户的汇报')
  })

  it('accept @ 用户的汇报 → 200', async () => {
    const anchor = await userSays('进展怎么样')
    const report = await agentRpc('comment/create', {
      taskId: 1,
      content: `汇报 ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(report.response.status).toBe(200)

    expect((await accept(Number(report.body.id))).response.status).toBe(200)
  })

  it('accept 可以带审查意见，带正文时写成 comment 事件', async () => {
    const anchor = await userSays('进展怎么样')
    const report = await agentRpc('comment/create', {
      taskId: 1,
      content: `汇报 ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(report.response.status).toBe(200)

    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: '复核：136/136 测试通过；无 blocking。',
      workflowAction: 'accept',
      reactionToEventId: Number(report.body.id),
    })
    expect(result.response.status).toBe(200)

    const row = await target.one(
      'SELECT "type", "content", "reactionToEventId" FROM "taskEvents" ORDER BY "id" DESC LIMIT 1',
    )
    expect(row?.type).toBe('comment')
    expect(String(row?.content)).toContain('136/136')
    expect(Number(row?.reactionToEventId)).toBe(Number(report.body.id))
  })

  it('回复可以带附件：落 comment，附件引用保留', async () => {
    const ref = await uploadTaskAttachment()
    const anchor = await userSays('回复里带一张图')
    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: `![shot](${ref}) ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(result.response.status).toBe(200)

    const row = await target.one(
      'SELECT "type", "content", "reactionToEventId" FROM "taskEvents" ORDER BY "id" DESC LIMIT 1',
    )
    expect(row?.type).toBe('comment')
    expect(String(row?.content)).toContain(ref)
    expect(Number(row?.reactionToEventId)).toBe(anchor)
  })

  it('accept 可以带附件', async () => {
    const ref = await uploadTaskAttachment()
    const anchor = await userSays('进展怎么样')
    const report = await agentRpc('comment/create', {
      taskId: 1,
      content: `汇报 ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(report.response.status).toBe(200)

    // webapp 与 CLI 两条路径都带上：正文引用 + attachmentRefs 入参
    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: `![shot](${ref})`,
      workflowAction: 'accept',
      reactionToEventId: Number(report.body.id),
      attachmentRefs: [ref],
    })
    expect(result.response.status).toBe(200)

    const row = await target.one(
      'SELECT "type", "content" FROM "taskEvents" ORDER BY "id" DESC LIMIT 1',
    )
    expect(row?.type).toBe('comment')
    expect(String(row?.content)).toContain(ref)
  })

  it('accept 短正文按轻回复落成 reaction，保留正文', async () => {
    const anchor = await userSays('进展怎么样')
    const report = await agentRpc('comment/create', {
      taskId: 1,
      content: `汇报 ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(report.response.status).toBe(200)

    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: '👍🏻',
      workflowAction: 'accept',
      reactionToEventId: Number(report.body.id),
    })
    expect(result.response.status).toBe(200)

    const row = await target.one(
      'SELECT "type", "content", "reactionToEventId" FROM "taskEvents" ORDER BY "id" DESC LIMIT 1',
    )
    expect(row?.type).toBe('reaction')
    expect(String(row?.content)).toBe('👍🏻')
    expect(Number(row?.reactionToEventId)).toBe(Number(report.body.id))
  })

  it('多 Agent 任务 reviewer 直接回答用户并自审 → 200', async () => {
    await target.client.query(
      'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (2,$$Agent 2$$,1,$$claude$$,1,1)',
    )
    await target.client.query(
      'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (2,1,2,1,$$active$$,1,1)',
    )
    await target.client.query(
      'UPDATE "tasks" SET "reviewerAgentId"=2, "agentIds"=$$[1,2]$$::jsonb WHERE "id"=1',
    )
    await target.syncIdentities()

    const anchor = await userSays('[@Agent 2](mention://agent/2) 你直接回我')
    const report = await agentRpcAs(2, 'comment/create', {
      taskId: 1,
      content: `汇报 ${mentionUser(humanId)}`,
      reactionToEventId: anchor,
    })
    expect(report.response.status).toBe(200)

    const result = await acceptAs(2, Number(report.body.id))
    expect(result.response.status).toBe(200)
  })
})

describe('提案 / 验收锚定用户评论（task 45597）', () => {
  async function eventCount(): Promise<number> {
    const row = await target.one('SELECT count(*)::int AS n FROM "taskEvents" WHERE "taskId"=1')
    return Number(row?.n)
  }

  function proposalWithAnchor(anchor: number) {
    return agentRpc('comment/create', {
      taskId: 1,
      content: `提案正文 ${mentionUser(humanId)}`,
      workflowAction: 'proposal',
      attachmentRefs: ['mention://attachment/1.md'],
      reactionToEventId: anchor,
    })
  }

  it('提案锚定用户评论：200，指针落库并随响应返回', async () => {
    await setStage('discussing')
    const anchor = await userSays('先看下提案')

    const result = await proposalWithAnchor(anchor)
    expect(result.response.status).toBe(200)
    expect(result.body.reactionToEventId).toBe(anchor)

    const row = await target.one(
      'SELECT "type", "workflowAction", "reactionToEventId" FROM "taskEvents" WHERE "id"=$1',
      [Number(result.body.id)],
    )
    expect(row.type).toBe('comment')
    expect(row.workflowAction).toBe('proposal')
    expect(Number(row.reactionToEventId)).toBe(anchor)
  })

  it('验收锚定用户评论：200，指针落库并随响应返回', async () => {
    await setStage('developing')
    const anchor = await userSays('验收文档呢')

    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: `验收正文 ${mentionUser(humanId)}`,
      workflowAction: 'acceptance',
      attachmentRefs: ['mention://attachment/1.md'],
      reactionToEventId: anchor,
    })
    expect(result.response.status).toBe(200)
    expect(result.body.reactionToEventId).toBe(anchor)

    const row = await target.one(
      'SELECT "type", "workflowAction", "reactionToEventId" FROM "taskEvents" WHERE "id"=$1',
      [Number(result.body.id)],
    )
    expect(row.type).toBe('comment')
    expect(row.workflowAction).toBe('acceptance')
    expect(Number(row.reactionToEventId)).toBe(anchor)
  })

  it('锚点不存在或属于别的任务：400 InvalidParams 且不落库', async () => {
    await setStage('discussing')
    await target.client.query(
      'INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (2,1,$1,$2,$3::jsonb,1,1,$4,false,1,1,1)',
      ['别的任务', 'open', '[1]', 'discussing'],
    )
    await target.client.query(
      'INSERT INTO "taskEvents" ("id","taskId","type","authorType","content","createdAt") VALUES ($1,$2,$3,$4,$5,1)',
      [9001, 2, 'comment', 'user', '别的任务的评论'],
    )

    for (const anchor of [99999999, 9001]) {
      const before = await eventCount()
      const result = await proposalWithAnchor(anchor)
      expect(result.response.status).toBe(400)
      expect(result.body.code).toBe('InvalidParams')
      expect(await eventCount()).toBe(before)
    }
  })

  it('锚点是轻回复：400 InvalidParams 且不落库', async () => {
    await setStage('discussing')
    const replyTarget = await userSays('先回我一句')
    const reaction = await rpc('comment/create', {
      taskId: 1,
      content: '👍',
      reactionToEventId: replyTarget,
    })
    expect(reaction.response.status).toBe(200)

    const before = await eventCount()
    const result = await proposalWithAnchor(Number(reaction.body.id))
    expect(result.response.status).toBe(400)
    expect(result.body.code).toBe('InvalidParams')
    expect(await eventCount()).toBe(before)
  })

  it('回归：reject 仍必须指向呈报', async () => {
    const plain = await agentRpc('comment/create', { taskId: 1, content: '普通评论' })
    expect(plain.response.status).toBe(200)

    const result = await reviewerReject(Number(plain.body.id))
    expect(result.response.status).toBe(400)
    expect(result.body.message).toBe('审查对象必须是呈报：提案、验收或 @ 用户的汇报')
  })
})
