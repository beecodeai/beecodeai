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
let secondHumanId: number
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'briefing-gate-'))
  target = await openTestDatabase('briefing_gate')
  humanToken = await seedHumanSession(target.database, 'briefing-gate')
  secondHumanId = Number(
    (
      await target.one(
        'INSERT INTO "users" ("displayName","account","status","createdAt","updatedAt") VALUES ($$Second$$,$$second$$,$$active$$,1,1) RETURNING "id"',
      )
    ).id,
  )
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,$$C$$,$1,1,1)',
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, 'http://127.0.0.1:1')
  await encryptSeededSecrets(target.database.orm)
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Agent One$$,1,$$claude$$,1,1),(2,$$Agent Two$$,1,$$claude$$,1,1),(3,$$Agent Three$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo$$,$$git$$,$$https://github.com/acme/repo.git$$,1,1)',
  )
  // 1: 双 Agent 父任务；2: 它的子任务（跨任务用）；3: 单 Agent 任务；4: Agent 建的无用户评论任务。
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","parentTaskId","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES (1,1,$$Parent$$,$$open$$,NULL,$$[1,2,3]$$::jsonb,1,2,$$developing$$,false,1,1,1), (2,1,$$Child$$,$$open$$,1,$$[3]$$::jsonb,3,3,$$discussing$$,false,1,1,1), (3,1,$$Solo$$,$$open$$,NULL,$$[1]$$::jsonb,1,1,$$discussing$$,false,1,1,1), (4,1,$$AgentMade$$,$$open$$,NULL,$$[1]$$::jsonb,1,2,$$developing$$,false,1,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1),(2,1,2,1,$$active$$,1,1),(3,2,3,1,$$active$$,1,1),(4,3,1,1,$$active$$,1,1),(5,1,3,1,$$active$$,1,1),(6,4,1,1,$$active$$,1,1)',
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
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function rpc(method: string, params: unknown, token = humanToken) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function agentRpc(method: string, params: unknown, sessionId = 1) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': String(sessionId),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

let eventSeq = 10_000
/** 直接插事件，绕开写入口的校验：测试只关心门禁怎么判锚点。 */
async function insertEvent(input: {
  taskId: number
  type: string
  authorType?: string
  authorId?: number | null
  authorTaskId?: number | null
  content?: string | null
  workflowAction?: string | null
  oldStage?: string | null
  newStage?: string | null
}): Promise<number> {
  const row = await target.one(
    `INSERT INTO "taskEvents" ("id","taskId","type","authorType","authorId","authorTaskId","createdAt","content","workflowAction","oldStage","newStage")
     VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10) RETURNING "id"`,
    (() => {
      eventSeq += 1
      return [
        eventSeq,
        input.taskId,
        input.type,
        input.authorType ?? 'user',
        input.authorId ?? (input.authorType === 'agent' ? null : 1),
        input.authorTaskId ?? null,
        input.content ?? null,
        input.workflowAction ?? null,
        input.oldStage ?? null,
        input.newStage ?? null,
      ]
    })(),
  )
  return Number(row.id)
}

const userComment = (taskId: number, content: string) =>
  insertEvent({ taskId, type: 'comment', authorType: 'user', authorId: 1, content })

describe('briefing authorization gate', () => {
  it('执行者回复任意用户评论都能 @ 用户；那条 @ 了别人也一样', async () => {
    const anchor = await userComment(1, '[@Agent Two](mention://agent/2) 你先看')
    const ok = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 进展', reactionToEventId: anchor },
      1,
    )
    expect(ok.response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: 1 })).body.items as Array<
      Record<string, unknown>
    >
    expect(events.find((event) => event.id === ok.body.id)).toMatchObject({
      type: 'comment',
      reactionToEventId: anchor,
    })
  })

  it('执行者 @ 用户不需要锚点：没指针、指针指向 Agent 评论都放行', async () => {
    const noPointer = await agentRpc('comment/create', {
      taskId: 1,
      content: '[@boss](mention://user/1) 进展',
    })
    expect(noPointer.response.status).toBe(200)

    const agentComment = await insertEvent({
      taskId: 1,
      type: 'comment',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      content: '内部说明',
    })
    const anyAnchor = await agentRpc('comment/create', {
      taskId: 1,
      content: '[@boss](mention://user/1) 进展',
      reactionToEventId: agentComment,
    })
    expect(anyAnchor.response.status).toBe(200)
    const events = (await rpc('task/getEvents', { taskId: 1 })).body.items as Array<
      Record<string, unknown>
    >
    expect(events.find((event) => event.id === anyAnchor.body.id)).toMatchObject({
      type: 'comment',
      reactionToEventId: agentComment,
    })
  })

  it('审查者只能回复 @ 过自己的用户评论', async () => {
    const notAddressed = await userComment(1, '验收文档呢？')
    const denied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 我来答', reactionToEventId: notAddressed },
      2,
    )
    expect(denied.response.status).toBe(403)

    const addressed = await userComment(1, '[@Agent Two](mention://agent/2) 你复审一下')
    const ok = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 复审结论', reactionToEventId: addressed },
      2,
    )
    expect(ok.response.status).toBe(200)
  })

  it('其他 Agent 同样必须被那条消息 @ 过', async () => {
    const notAddressed = await userComment(1, '[@Agent One](mention://agent/1) 看下')
    const denied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 插一句', reactionToEventId: notAddressed },
      5,
    )
    expect(denied.response.status).toBe(403)

    const addressed = await userComment(1, '[@Agent Three](mention://agent/3) 你说呢')
    const ok = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 我的看法', reactionToEventId: addressed },
      5,
    )
    expect(ok.response.status).toBe(200)
  })

  it('跨任务会话的 Agent 不能 @ 本任务用户', async () => {
    const anchor = await userComment(2, '[@Agent One](mention://agent/1) 父任务看一下')
    const denied = await agentRpc(
      'comment/create',
      { taskId: 2, content: '[@boss](mention://user/1) 我来同步', reactionToEventId: anchor },
      1,
    )
    expect(denied.response.status).toBe(403)
    expect(String(denied.body.message)).toContain('只有本任务会话里的 Agent')
  })

  it('审查者可以用 @ 过自己的流程动作或自动跟进当锚点；其它系统通知不行', async () => {
    const workflow = await insertEvent({
      taskId: 1,
      type: 'workflow_action',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      workflowAction: 'confirm',
      oldStage: 'discussing',
      newStage: 'developing',
      content: '[@Agent Two](mention://agent/2) 请审查',
    })
    const viaWorkflow = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 阶段结论', reactionToEventId: workflow },
      2,
    )
    expect(viaWorkflow.response.status).toBe(200)

    const followUp = await insertEvent({
      taskId: 1,
      type: 'auto_follow_up',
      authorType: 'system',
      authorId: null,
      content: '[@Agent Two](mention://agent/2) 该任务 2 小时没有动静',
    })
    const viaFollowUp = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 进展同步', reactionToEventId: followUp },
      2,
    )
    expect(viaFollowUp.response.status).toBe(200)

    const closed = await insertEvent({
      taskId: 1,
      type: 'task_closed',
      authorType: 'system',
      authorId: null,
      content: '[@Agent Two](mention://agent/2) 已关闭',
    })
    const viaClosed = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 收个尾', reactionToEventId: closed },
      2,
    )
    expect(viaClosed.response.status).toBe(403)
  })

  it('重复任务触发不是锚点：审查者不行，执行者不需要锚点', async () => {
    const triggered = await insertEvent({
      taskId: 1,
      type: 'task_triggered',
      authorType: 'system',
      authorId: null,
    })
    const reviewerDenied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 今日跟进', reactionToEventId: triggered },
      2,
    )
    expect(reviewerDenied.response.status).toBe(403)
    expect(reviewerDenied.body.code).toBe('BRIEFING_NOT_ALLOWED')

    const executorOk = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 今日跟进', reactionToEventId: triggered },
      1,
    )
    expect(executorOk.response.status).toBe(200)
  })

  it('审查者不能借 accept / reject 的指针 @ 用户', async () => {
    const card = await insertEvent({
      taskId: 1,
      type: 'comment',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      workflowAction: 'acceptance',
      content: '[@boss](mention://user/1) 验收',
    })
    const denied = await agentRpc(
      'comment/create',
      {
        taskId: 1,
        content: '[@boss](mention://user/1) 合 PR',
        workflowAction: 'reject',
        reactionToEventId: card,
      },
      2,
    )
    expect(denied.response.status).toBe(403)
    expect(String(denied.body.message)).toContain('审查动作')
  })

  it('成员变更、空白正文仍拒绝', async () => {
    const anchor = await userComment(1, '看下')
    for (const extra of [
      { agentChanges: [{ action: 'pause_agent', agentId: 2 }] },
      { content: '   ' },
    ]) {
      const result = await agentRpc('comment/create', {
        taskId: 1,
        content: '[@boss](mention://user/1) 带东西',
        reactionToEventId: anchor,
        ...extra,
      })
      expect(result.response.status).toBe(400)
    }
  })

  it('用户创建的任务描述可以当 @ 用户锚点（描述 @ 了审查者）；Agent 创建的不行', async () => {
    const created = await insertEvent({ taskId: 1, type: 'task_created', content: '任务描述' })
    // task_created 的正文是任务行当前描述的读时投影；门禁不能只读事件行的空 content。
    await target.client.query('UPDATE "tasks" SET "description"=$1 WHERE "id"=1', [
      '[@Agent One](mention://agent/1) [@Agent Two](mention://agent/2) 请处理',
    ])

    // 审查者回复任务创建但不 @ 用户：只是线程回复，放行。
    const reviewerThreadReply = await agentRpc(
      'comment/create',
      { taskId: 1, content: '内部说明', reactionToEventId: created },
      2,
    )
    expect(reviewerThreadReply.response.status).toBe(200)

    // 描述 @ 了审查者：可以回复任务创建并 @ 用户。
    const reviewerBriefing = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 回复创建', reactionToEventId: created },
      2,
    )
    expect(reviewerBriefing.response.status).toBe(200)

    // 描述没 @ 审查者：仍 403。
    await target.client.query('UPDATE "tasks" SET "description"=$1 WHERE "id"=1', ['任务描述'])
    const reviewerNotAddressed = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 回复创建', reactionToEventId: created },
      2,
    )
    expect(reviewerNotAddressed.response.status).toBe(403)
    expect(reviewerNotAddressed.body.code).toBe('BRIEFING_NOT_ALLOWED')

    // 执行者免锚点：带 @ 用户也放行。
    const executorBriefing = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 回复创建', reactionToEventId: created },
      1,
    )
    expect(executorBriefing.response.status).toBe(200)

    // Agent 创建的任务描述：作者不是用户，不能当锚点。
    await target.client.query('UPDATE "tasks" SET "description"=$1 WHERE "id"=1', [
      '[@Agent Two](mention://agent/2) 请处理',
    ])
    const agentCreated = await insertEvent({
      taskId: 1,
      type: 'task_created',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      content: '任务描述',
    })
    const reviewerAgentCreated = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 回复创建', reactionToEventId: agentCreated },
      2,
    )
    expect(reviewerAgentCreated.response.status).toBe(403)
    expect(reviewerAgentCreated.body.code).toBe('BRIEFING_NOT_ALLOWED')

    // 轻回复仍不能当目标。
    const reaction = await insertEvent({
      taskId: 1,
      type: 'reaction',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      content: '👍',
    })
    const toReaction = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 回复轻回复', reactionToEventId: reaction },
      1,
    )
    expect(toReaction.response.status).toBe(400)
  })

  it('done 阶段执行者仍可回复用户消息并 @ 用户', async () => {
    await target.client.query('UPDATE "tasks" SET "workflowStage"=\'done\' WHERE "id"=1')
    const anchor = await userComment(1, '复盘一下')
    const ok = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 复盘结论', reactionToEventId: anchor },
      1,
    )
    expect(ok.response.status).toBe(200)
  })

  it('Agent 建的任务没有用户评论：没指针也能 @ 用户；回复流程动作仍 200', async () => {
    const ok = await agentRpc(
      'comment/create',
      { taskId: 4, content: '[@boss](mention://user/1) 进度' },
      6,
    )
    expect(ok.response.status).toBe(200)

    const card = await insertEvent({
      taskId: 4,
      type: 'workflow_action',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      workflowAction: 'confirm',
      oldStage: 'discussing',
      newStage: 'developing',
      content: '',
    })
    const viaCard = await agentRpc(
      'comment/create',
      { taskId: 4, content: '[@boss](mention://user/1) 进度', reactionToEventId: card },
      6,
    )
    expect(viaCard.response.status).toBe(200)
  })

  it('只 @ 停用账号也算 @ 用户：审查者没锚点仍被拦', async () => {
    const disabledId = Number(
      (
        await target.one(
          'INSERT INTO "users" ("displayName","account","status","createdAt","updatedAt") VALUES ($$Gone$$,$$gone$$,$$disabled$$,1,1) RETURNING "id"',
        )
      ).id,
    )
    // 不 @ 用户时门禁不介入；@ 停用账号同样算 @ 用户，会走到锚点校验。
    const noMention = await agentRpc('comment/create', { taskId: 1, content: '看下' }, 2)
    expect(noMention.response.status).toBe(200)

    const denied = await agentRpc(
      'comment/create',
      { taskId: 1, content: `[@Gone](mention://user/${disabledId}) 看一下` },
      2,
    )
    expect(denied.response.status).toBe(403)
  })

  it('回复 PR 合并通知：执行者 @ 用户放行；审查者 @ 用户被拦', async () => {
    const merged = await insertEvent({
      taskId: 1,
      type: 'pull_request_merged',
      authorType: 'system',
      authorId: null,
      content: 'PR #7 已合并',
    })
    const executorOk = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 已核查', reactionToEventId: merged },
      1,
    )
    expect(executorOk.response.status).toBe(200)

    const reviewerDenied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 已核查', reactionToEventId: merged },
      2,
    )
    expect(reviewerDenied.response.status).toBe(403)
  })

  it('审查者 accept 正文 @ 用户同样被拦', async () => {
    const card = await insertEvent({
      taskId: 1,
      type: 'comment',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      workflowAction: 'proposal',
      content: '[@boss](mention://user/1) 提案',
    })
    const denied = await agentRpc(
      'comment/create',
      {
        taskId: 1,
        content: '[@boss](mention://user/1) 通过',
        workflowAction: 'accept',
        reactionToEventId: card,
      },
      2,
    )
    expect(denied.response.status).toBe(403)
    expect(String(denied.body.message)).toContain('审查动作')
  })

  it('单 Agent 任务：执行者 @ 用户不需要锚点', async () => {
    const noAnchor = await agentRpc(
      'comment/create',
      { taskId: 3, content: '[@boss](mention://user/1) 进度' },
      4,
    )
    expect(noAnchor.response.status).toBe(200)

    const anchor = await userComment(3, '现在怎么样')
    const withAnchor = await agentRpc(
      'comment/create',
      { taskId: 3, content: '[@boss](mention://user/1) 进度', reactionToEventId: anchor },
      4,
    )
    expect(withAnchor.response.status).toBe(200)
  })

  it('审查者回复一条没 @ 它的流程动作 → 403', async () => {
    const card = await insertEvent({
      taskId: 1,
      type: 'workflow_action',
      authorType: 'agent',
      authorId: 1,
      authorTaskId: 1,
      workflowAction: 'acceptance',
      oldStage: 'developing',
      newStage: 'acceptance',
      content: '[@boss](mention://user/1) 验收',
    })
    const denied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 我也说一句', reactionToEventId: card },
      2,
    )
    expect(denied.response.status).toBe(403)
  })

  it('执行者停用或为空时，审查者仍必须被那条消息 @ 过', async () => {
    await target.client.query(
      'UPDATE "tasks" SET "agentIds"=\'[2,3]\'::jsonb, "pausedAgentIds"=\'[1]\'::jsonb WHERE "id"=1',
    )
    const notAddressed = await userComment(1, '现在什么情况')
    const denied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 我说一下', reactionToEventId: notAddressed },
      2,
    )
    expect(denied.response.status).toBe(403)

    const addressed = await userComment(1, '[@Agent Two](mention://agent/2) 你说')
    const ok = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 情况是', reactionToEventId: addressed },
      2,
    )
    expect(ok.response.status).toBe(200)

    // 执行者为空同样不特殊：审查者还是只能回复 @ 过自己的消息。
    await target.client.query('UPDATE "tasks" SET "executorAgentId"=NULL WHERE "id"=1')
    const stillDenied = await agentRpc(
      'comment/create',
      { taskId: 1, content: '[@boss](mention://user/1) 再说一句', reactionToEventId: notAddressed },
      2,
    )
    expect(stillDenied.response.status).toBe(403)
  })

  it('用户自己 @ 用户不受门禁影响', async () => {
    const ok = await rpc('comment/create', {
      taskId: 1,
      content: '[@Second](mention://user/' + secondHumanId + ') 你看下',
    })
    expect(ok.response.status).toBe(200)
  })
})
