import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const BT = String.fromCharCode(96)
// 未闭合围栏吞掉了空行之后的正文，用户可见的内容丢失。
const unclosedFence = '第一段\n\n' + BT.repeat(3) + 'ts\nconst a = 1\n\n第二段\n'
const mermaidBad = BT.repeat(3) + 'mermaid\nflowchart TD\n A[Broken\n' + BT.repeat(3)

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let api: Server
let base: string
let humanToken: string
const computerToken = '1.' + Buffer.alloc(32, 7).toString('base64url')

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'markdown-gate-'))
  target = await openTestDatabase('markdown_gate')
  await seedHumanSession(target.database, 'markdown-agent-owner')
  humanToken = await seedHumanSession(target.database, 'markdown-human')
  const users = await target.query<{ id: number }>('SELECT "id" FROM "users" ORDER BY "id"')
  const ownerUserId = Number(users[0]?.id)
  const humanUserId = Number(users[1]?.id)
  await target.client.query(
    'INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,$$Agent computer$$,$2,1,1)',
    [ownerUserId, computerTokenHash(computerToken)],
  )
  await target.client.query(
    'INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,$$Agent$$,1,$$claude$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,$$Repo$$,$$git$$,$$https://example.test/repo.git$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","createdAt","updatedAt") VALUES (1,1,$$Task$$,$$open$$,$$[1]$$::jsonb,1,1,$$discussing$$,false,1,1),(2,1,$$Todo$$,$$open$$,$$[]$$::jsonb,NULL,NULL,$$discussing$$,false,1,1)',
  )
  await target.client.query(
    'INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES (1,1,1,1,$$active$$,1,1)',
  )
  await target.client.query(
    'INSERT INTO "taskEvents" ("id","taskId","type","authorId","authorType","createdAt","content") VALUES (100,1,$$comment$$,$1,$$user$$,1,$$[@A](mention://agent/1)$$)',
    [humanUserId],
  )
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.test',
    attachmentDir: join(root, 'attachments'),
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const address = api.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

function agentHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Computer ${computerToken}`,
    'x-beecodeai-caller-session-id': '1',
  }
}

/** 上传用：不能带 content-type，multipart 的 boundary 由 fetch 生成。 */
function agentUploadHeaders(): Record<string, string> {
  return {
    authorization: `Computer ${computerToken}`,
    'x-beecodeai-caller-session-id': '1',
  }
}

async function agentRpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: agentHeaders(),
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

function markdownForm(filename: string, content: string, taskId?: number) {
  const form = new FormData()
  form.set(
    'file',
    new File([new TextEncoder().encode(content)], filename, { type: 'text/markdown' }),
  )
  if (taskId !== undefined) form.set('taskId', String(taskId))
  return form
}

async function upload(form: FormData, headers: Record<string, string>) {
  const response = await fetch(`${base}/api/attachment/upload`, {
    method: 'POST',
    headers,
    body: form,
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

async function attachmentCount(): Promise<number> {
  const row = await target.one<{ count: number }>(
    'SELECT count(*)::int AS count FROM "attachments"',
  )
  return Number(row?.count ?? 0)
}

describe('发布口 Markdown 校验', () => {
  it('Agent 评论内容格式错误被拒，且不写事件；合法内容正常发布', async () => {
    const before = await target.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM "taskEvents"',
    )
    const bad = await agentRpc('comment/create', { taskId: 1, content: unclosedFence })
    expect(bad.response.status).toBe(400)
    expect(String(bad.body.message)).toContain('评论正文有')
    expect(String(bad.body.message)).toContain('第 3 行')
    const after = await target.one<{ count: number }>(
      'SELECT count(*)::int AS count FROM "taskEvents"',
    )
    expect(after?.count).toBe(before?.count)

    const good = await agentRpc('comment/create', { taskId: 1, content: '# 标题\n\n正文' })
    expect(good.response.status).toBe(200)
  })

  it('Mermaid 语法错误在发布口被拒', async () => {
    const result = await agentRpc('comment/create', { taskId: 1, content: mermaidBad })
    expect(result.response.status).toBe(400)
    expect(String(result.body.message)).toContain('Mermaid 图语法错误')
  }, 30_000)

  it('Mermaid 内容错误（负数饼图、父组不存在、图头 YAML 坏）给 400 而不是 500', async () => {
    const definitions = [
      ['pie', ' "Apples": -20', ' "Bananas": 30'].join('\n'),
      // 切片名里出现 DOMPurify 这类词，不能改变 400/500 归类。
      ['pie', ' "DOMPurify": -20', ' "window": 30'].join('\n'),
      ['architecture-beta', ' group api(cloud)[API]', ' service db(database)[DB] in missing'].join(
        '\n',
      ),
      ['---', 'title: [unclosed', '---', 'flowchart TD', ' A-->B'].join('\n'),
    ]
    for (const definition of definitions) {
      const content = BT.repeat(3) + 'mermaid\n' + definition + '\n' + BT.repeat(3)
      const result = await agentRpc('comment/create', { taskId: 1, content })
      expect(result.response.status, definition.split('\n')[0]).toBe(400)
      expect(String(result.body.message)).toContain('Mermaid 图语法错误')
    }
  }, 60_000)

  it('Agent 任务描述格式错误被拒（task/create 与 task/update）', async () => {
    const createBad = await agentRpc('task/create', {
      repoId: 1,
      title: '新任务',
      description: unclosedFence,
      sourceEventId: 100,
    })
    expect(createBad.response.status).toBe(400)
    expect(String(createBad.body.message)).toContain('任务描述有')

    const createGood = await agentRpc('task/create', {
      repoId: 1,
      title: '新任务',
      description: '# 正常描述',
      sourceEventId: 100,
    })
    expect(createGood.response.status).toBe(200)

    const updateBad = await agentRpc('task/update', { id: 2, description: unclosedFence })
    expect(updateBad.response.status).toBe(400)
    expect(String(updateBad.body.message)).toContain('任务描述有')

    const updateGood = await agentRpc('task/update', { id: 2, description: '# 正常描述' })
    expect(updateGood.response.status).toBe(200)
  })

  it('引用他处旧 Markdown 附件不重检：评论正常发布', async () => {
    const uploaded = await upload(markdownForm('old.md', unclosedFence), humanHeaders(humanToken))
    expect(uploaded.response.status).toBe(200)
    const ref = String(uploaded.body.attachmentRef)
    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: `[旧文档](${ref})`,
    })
    expect(result.response.status).toBe(200)
  })
})

describe('上传口 Markdown 校验', () => {
  it('Agent 上传 .md/.MD/.markdown 格式错误被拒，且不留附件', async () => {
    const before = await attachmentCount()
    for (const filename of ['bad.md', 'BAD.MD', 'bad.markdown']) {
      const result = await upload(markdownForm(filename, unclosedFence, 1), agentUploadHeaders())
      expect(result.response.status, filename).toBe(400)
      expect(String(result.body.message)).toContain(`附件「${filename}」`)
    }
    expect(await attachmentCount()).toBe(before)
  })

  it('普通文本附件与人工上传不拦；Agent 合法 Markdown 正常上传', async () => {
    const txt = await upload(markdownForm('note.txt', unclosedFence, 1), agentUploadHeaders())
    expect(txt.response.status).toBe(200)

    const human = await upload(markdownForm('human.md', unclosedFence), humanHeaders(humanToken))
    expect(human.response.status).toBe(200)

    const good = await upload(markdownForm('good.md', '# 正常文档', 1), agentUploadHeaders())
    expect(good.response.status).toBe(200)
  })
})
