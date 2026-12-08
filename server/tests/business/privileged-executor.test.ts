import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let base: string
let daemonBase: string
let db: ServerDatabase
let api: Server
let daemon: Server
let deps: ServerDependencies
let target: OpenTestDatabase
let merged: boolean
const daemonCalls: string[] = []
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'privileged-executor-'))
  merged = false
  daemonCalls.length = 0
  daemon = createServer(async (req, res) => {
    daemonCalls.push(req.url ?? '')
    let result: unknown
    if (req.url === '/api/daemon/pullRequest/view') {
      result = {
        title: 'BPR',
        body: 'BPR body',
        state: merged ? 'merged' : 'open',
        author: 'dev',
        isDraft: false,
        head: { label: 'feature/head', sha: 'abc' },
        base: { label: 'feature/integration' },
        updatedAt: 1,
        mergeable: !merged,
        mergeState: merged ? 'terminal' : 'mergeable',
        mergeConditions: [],
        changeSummary: {
          status: 'available',
          commitCount: 2,
          changedFileCount: 5,
          deletedFileCount: 1,
          addedLineCount: 72,
          deletedLineCount: 9,
          lowerBoundFields: [],
        },
      }
    } else if (req.url === '/api/daemon/pullRequest/merge') {
      merged = true
      result = {
        outcome: 'merged',
        cliSucceeded: true,
        cliFailureReason: null,
        diagnostic: null,
        snapshot: {
          title: 'BPR',
          body: 'BPR body',
          state: 'merged',
          author: 'dev',
          isDraft: false,
          head: { label: 'feature/head', sha: 'abc' },
          base: { label: 'feature/integration' },
          updatedAt: 1,
          mergeable: false,
          mergeState: 'terminal',
          mergeConditions: [],
          changeSummary: {
            status: 'available',
            commitCount: 2,
            changedFileCount: 5,
            deletedFileCount: 1,
            addedLineCount: 72,
            deletedLineCount: 9,
            lowerBoundFields: [],
          },
        },
      }
    } else {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'MethodNotFound', message: 'missing' }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const daemonAddress = daemon.address()
  if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('missing daemon address')
  daemonBase = `http://127.0.0.1:${daemonAddress.port}`

  target = await openTestDatabase('privileged_executor')
  db = target.database
  await target.client.query(
    `INSERT INTO "users" ("id","account","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt") VALUES (1,'u1@test','U1','active','x',false,1,1)`,
  )
  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,1,'C',$1,1,1)`,
    [computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, daemonBase)
  await target.client.query(`
    INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES
      (1,'Agent 1',1,'claude',1,1),
      (2,'Target executor',1,'claude',1,1),
      (3,'Target reviewer',1,'claude',1,1);
    INSERT INTO "repos" ("id","name","repoType","gitUrl","createdAt","updatedAt") VALUES (1,'Repo 1','git','https://github.com/acme/repo.git',1,1);
    INSERT INTO "tasks" ("id","repoId","title","status","agentIds","executorAgentId","reviewerAgentId","workflowStage","privilegedMode","ownerUserId","createdAt","updatedAt") VALUES
      (1,1,'Source','open','[1]'::jsonb,1,1,'developing',false,1,1,1),
      (2,1,'Target','open','[2,3]'::jsonb,2,2,'discussing',false,1,1,1);
    INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","createdAt","updatedAt") VALUES
      (1,1,1,1,'active',1,1),
      (2,2,2,1,'active',1,1);
  `)
  await encryptSeededSecrets(target.database.orm)
  await target.syncIdentities()
  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
  })
  api = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const apiAddress = api.address()
  if (!apiAddress || typeof apiAddress === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${apiAddress.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function agentRpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-caller-session-id': '1',
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('privileged executor Boss-equivalent permissions', () => {
  it('lets a member Agent manage another Task agents without privilege', async () => {
    const params = {
      taskId: 2,
      content: '',
      agentChanges: [{ action: 'assign_role', role: 'reviewer', toAgentId: 3 }],
    }
    const allowed = await agentRpc('comment/create', params)
    expect(allowed.response.status).toBe(200)
    expect(await target.one('SELECT "reviewerAgentId" FROM "tasks" WHERE "id"=2')).toEqual({
      reviewerAgentId: 3,
    })
    expect(
      await target.one(
        'SELECT "authorId","authorTaskId" FROM "taskEvents" WHERE "taskId"=2 ORDER BY "id" DESC LIMIT 1',
      ),
    ).toEqual({ authorId: 1, authorTaskId: 1 })
  })

  it('allows cross-task Boss workflow actions only for the privileged source executor', async () => {
    const params = {
      taskId: 2,
      content: 'approve child proposal',
      attachmentRefs: [],
      workflowAction: 'confirm',
    }
    const denied = await agentRpc('comment/create', params)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const allowed = await agentRpc('comment/create', params)
    expect(allowed.response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=2')).toEqual({
      workflowStage: 'developing',
    })
  })

  it('rejects a source Session that belongs to another Task before PR merge routing', async () => {
    const params = { taskId: 2, url: 'https://github.com/acme/repo/pull/42' }
    const denied = await agentRpc('pullRequest/merge', params)
    expect(denied.response.status).toBe(404)
    expect(denied.body.code).toBe('SessionNotFound')
    expect(daemonCalls).toEqual([])

    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const allowed = await agentRpc('pullRequest/merge', params)
    expect(allowed.response.status).toBe(404)
    expect(allowed.body.code).toBe('SessionNotFound')
    expect(daemonCalls).toEqual([])
  })

  it('keeps the privileged Agent own-task stage actions', async () => {
    await target.client.query('UPDATE "tasks" SET "privilegedMode"=true WHERE "id"=1')
    const result = await agentRpc('comment/create', {
      taskId: 1,
      content: 'back to discussion',
      attachmentRefs: [],
      workflowAction: 'rediscuss',
    })
    expect(result.response.status).toBe(200)
    expect(await target.one('SELECT "workflowStage" FROM "tasks" WHERE "id"=1')).toEqual({
      workflowStage: 'discussing',
    })
  })

  it('rejects privileged cross-task workflow actions when the source Agent is no longer executor', async () => {
    await target.client.query(
      'UPDATE "tasks" SET "privilegedMode"=true,"executorAgentId"=2 WHERE "id"=1',
    )
    const denied = await agentRpc('comment/create', {
      taskId: 2,
      content: 'approve child proposal',
      workflowAction: 'confirm',
    })
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })
})
