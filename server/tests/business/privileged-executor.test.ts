import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'

let root: string
let base: string
let daemonBase: string
let db: ServerDatabase
let api: Server
let daemon: Server
let deps: ServerDependencies
let merged: boolean
const daemonCalls: string[] = []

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
        state: merged ? 'merged' : 'open',
        author: 'dev',
        isDraft: false,
        head: { label: 'feature/head', sha: 'abc' },
        base: { label: 'feature/integration' },
        updatedAt: 1,
        mergeable: !merged,
        mergeState: merged ? 'terminal' : 'mergeable',
        mergeConditions: [],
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
          state: 'merged',
          author: 'dev',
          isDraft: false,
          head: { label: 'feature/head', sha: 'abc' },
          base: { label: 'feature/integration' },
          updatedAt: 1,
          mergeable: false,
          mergeState: 'terminal',
          mergeConditions: [],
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

  db = openDatabase(join(root, 'server.db'))
  db.sqlite.exec(`
    INSERT INTO computers(id,displayName,daemonEndpoint,createdAt,updatedAt) VALUES('c','C','${daemonBase}',1,1);
    INSERT INTO agents(id,computerId,runtimeType,createdAt,updatedAt) VALUES
      ('coordinator','c','claude',1,1),
      ('target-executor','c','claude',1,1),
      ('target-reviewer','c','claude',1,1);
    INSERT INTO repos(id,repoType,gitUrl,createdAt,updatedAt) VALUES('r','git','https://github.com/acme/repo.git',1,1);
    INSERT INTO tasks(id,num,repoId,title,status,agentIds,executorAgentId,reviewerAgentId,workflowStage,privilegedMode,createdAt,updatedAt) VALUES
      ('source',1,'r','Source','open','["coordinator"]','coordinator','coordinator','developing',0,1,1),
      ('target',2,'r','Target','open','["target-executor","target-reviewer"]','target-executor','target-executor','proposed',0,1,1);
    INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,createdAt,updatedAt) VALUES
      ('source-session','source','coordinator','c','active',1,1),
      ('target-session','target','target-executor','c','active',1,1);
  `)
  deps = createServerDependencies(db, { publicUrl: 'https://center.test' })
  api = createServer(
    toNodeHandler(buildApp({ deps, router: createRouter(), version: 'test' }), deps),
  )
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve))
  const apiAddress = api.address()
  if (!apiAddress || typeof apiAddress === 'string') throw new Error('missing api address')
  base = `http://127.0.0.1:${apiAddress.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()))
  await new Promise<void>((resolve) => daemon.close(() => resolve()))
  await deps.coordinator.stop()
  db.close()
  rmSync(root, { recursive: true, force: true })
})

function sourceContext() {
  return Buffer.from(
    JSON.stringify({
      sessionId: 'source-session',
      agentId: 'coordinator',
      taskId: 'source',
    }),
  ).toString('base64url')
}

async function agentRpc(method: string, params: unknown) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-beecodeai-session-context': sourceContext(),
    },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('privileged executor Boss-equivalent permissions', () => {
  it('allows cross-task member management only after the source executor gains privilege', async () => {
    const params = {
      id: 'target',
      changes: [{ action: 'assign_role', role: 'reviewer', toAgentId: 'target-reviewer' }],
    }
    const denied = await agentRpc('task/updateAgents', params)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    db.sqlite.prepare("UPDATE tasks SET privilegedMode=1 WHERE id='source'").run()
    const allowed = await agentRpc('task/updateAgents', params)
    expect(allowed.response.status).toBe(200)
    expect(allowed.body.reviewerAgentId).toBe('target-reviewer')
    expect(
      db.sqlite
        .prepare(
          "SELECT authorId,authorTaskId FROM taskEvents WHERE taskId='target' ORDER BY id DESC",
        )
        .get(),
    ).toEqual({ authorId: 'coordinator', authorTaskId: 'source' })
  })

  it('allows cross-task Boss workflow actions only for the privileged source executor', async () => {
    const params = {
      taskId: 'target',
      content: 'approve child proposal',
      attachmentRefs: [],
      workflowAction: 'approve-proposal',
    }
    const denied = await agentRpc('comment/create', params)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')

    db.sqlite.prepare("UPDATE tasks SET privilegedMode=1 WHERE id='source'").run()
    const allowed = await agentRpc('comment/create', params)
    expect(allowed.response.status).toBe(200)
    expect(db.sqlite.prepare("SELECT workflowStage FROM tasks WHERE id='target'").get()).toEqual({
      workflowStage: 'developing',
    })
  })

  it('allows the privileged source executor to merge a cross-task BPR', async () => {
    const params = { taskId: 'target', url: 'https://github.com/acme/repo/pull/42' }
    const denied = await agentRpc('pullRequest/merge', params)
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
    expect(daemonCalls).toEqual(['/api/daemon/pullRequest/view'])

    daemonCalls.length = 0
    db.sqlite.prepare("UPDATE tasks SET privilegedMode=1 WHERE id='source'").run()
    const allowed = await agentRpc('pullRequest/merge', params)
    expect(allowed.response.status).toBe(200)
    expect(allowed.body.outcome).toBe('merged')
    expect(daemonCalls.filter((path) => path.startsWith('/api/daemon/pullRequest/'))).toEqual([
      '/api/daemon/pullRequest/view',
      '/api/daemon/pullRequest/merge',
      '/api/daemon/pullRequest/view',
    ])
  })

  it('keeps the privileged Agent own-task executor workflow actions', async () => {
    db.sqlite.prepare("UPDATE tasks SET privilegedMode=1 WHERE id='source'").run()
    const result = await agentRpc('comment/create', {
      taskId: 'source',
      content: 'ready for review',
      attachmentRefs: [],
      workflowAction: 'request-review',
    })
    expect(result.response.status).toBe(200)
    expect(db.sqlite.prepare("SELECT workflowStage FROM tasks WHERE id='source'").get()).toEqual({
      workflowStage: 'reviewing',
    })
  })

  it('rejects cross-task management when the privileged source Agent is no longer executor', async () => {
    db.sqlite
      .prepare(
        "UPDATE tasks SET privilegedMode=1,executorAgentId='target-executor' WHERE id='source'",
      )
      .run()
    const denied = await agentRpc('task/updateAgents', {
      id: 'target',
      changes: [{ action: 'assign_role', role: 'reviewer', toAgentId: 'target-reviewer' }],
    })
    expect(denied.response.status).toBe(403)
    expect(denied.body.code).toBe('PermissionDenied')
  })
})
