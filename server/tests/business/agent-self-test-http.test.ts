import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

/**
 * 智能体自检的真实端点回归（task 43944）：走真实 HTTP POST /api/agent/selfTest。
 * 自检 Agent 的回复评论由假 Daemon 用真实 comment/create RPC（自检同款身份）发出，
 * 因此它同时覆盖自检编排和 task 43944 的权限修复；权限若被拒，端点会返回 OutcomeUnknown 而不是 ok。
 */
let root: string
let target: OpenTestDatabase
let db: ServerDatabase
let deps: ServerDependencies
let server: Server
let daemon: Server
let base: string
let ownerToken: string
let commentStatus = 0
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function sseBlock(id: number, value: unknown): string {
  return `id: ${id}\nevent: session-message\ndata: ${JSON.stringify(value)}\n\n`
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>)
      } catch {
        resolve({})
      }
    })
  })
}

function sendJson(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'agent-self-test-http-'))
  target = await openTestDatabase('agent_self_test_http')
  db = target.database
  commentStatus = 0
  ownerToken = await seedHumanSession(db, 'self-test-owner', { isSuperAdmin: true })
  const owner = await target.one<{ id: number }>(
    'SELECT "id" FROM "users" WHERE "account" LIKE $1 ORDER BY "id" DESC LIMIT 1',
    ['self-test-owner-%'],
  )
  if (!owner) throw new Error('missing owner')

  daemon = createServer((req, res) => {
    void (async () => {
      const path = req.url ?? ''
      if (path === '/api/daemon/session/ensure') {
        await readBody(req)
        sendJson(res, { status: 'accepted', lastStatus: 'preparing', disposition: 'started' })
        return
      }
      if (path === '/api/daemon/session/status') {
        const body = await readBody(req)
        const sessionIds = Array.isArray(body.sessionIds) ? (body.sessionIds as number[]) : []
        sendJson(res, {
          sessions: sessionIds.map((sessionId) => ({
            sessionId,
            runtimePresent: true,
            lastStatus: 'idle',
            workdir: '/tmp/self-test-workdir',
            checkpoint: null,
          })),
        })
        return
      }
      if (path === '/api/daemon/session/eventsAvailable') {
        await readBody(req)
        sendJson(res, { status: 'accepted' })
        return
      }
      if (path === '/api/daemon/session/messages') {
        await readBody(req)
        sendJson(res, { events: [], nextCursor: 0, hasMore: false })
        return
      }
      if (path === '/api/daemon/session/stop') {
        const body = await readBody(req)
        await target.client.query('UPDATE "sessions" SET "lastStatus"=$1 WHERE "id"=$2', [
          'ended',
          Number(body.sessionId),
        ])
        sendJson(res, { status: 'stopped' })
        return
      }
      if (path === '/api/daemon/session/messagesStream') {
        const body = await readBody(req)
        const sessionId = Number(body.sessionId)
        const session = await target.one<{ taskId: number }>(
          'SELECT "taskId" FROM "sessions" WHERE "id"=$1',
          [sessionId],
        )
        if (!session) throw new Error('missing session')
        // 自检 Agent 的真实动作：用真实 Server RPC 发回复评论，走被测的权限判定。
        const comment = await fetch(`${base}/api/comment/create`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Computer ${computerToken}`,
            'x-beecodeai-caller-session-id': String(sessionId),
          },
          body: JSON.stringify({ taskId: session.taskId, content: '收到' }),
        })
        commentStatus = comment.status
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.write(
          sseBlock(1, {
            type: 'TurnEnded',
            sessionId,
            seq: 1,
            data: { type: 'TurnEnded', outcome: 'completed' },
          }),
        )
        res.write(
          sseBlock(2, {
            type: 'SessionTerminated',
            sessionId,
            seq: 2,
            data: { reason: 'closed', closeCause: 'close' },
          }),
        )
        res.end()
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 'MethodNotFound', message: 'missing' }))
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
  const daemonAddress = daemon.address()
  if (!daemonAddress || typeof daemonAddress === 'string') throw new Error('missing daemon address')

  await target.client.query(
    `INSERT INTO "computers" ("id","ownerUserId","name","tokenHash","createdAt","updatedAt") VALUES (1,$1,'C',$2,1,1)`,
    [owner.id, computerTokenHash(computerToken)],
  )
  setTestDaemonEndpoint(1, `http://127.0.0.1:${daemonAddress.port}`)
  await target.client.query(
    `INSERT INTO "agents" ("id","name","computerId","runtimeType","createdAt","updatedAt") VALUES (1,'Agent 1',1,'claude',1,1)`,
  )
  await target.syncIdentities()
  await encryptSeededSecrets(target.database.orm)

  deps = createServerDependencies(db, {
    daemonTransport: createTestDaemonTransport(db),
    publicUrl: 'https://center.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing server address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (daemon) await new Promise<void>((resolve) => daemon.close(() => resolve()))
  if (deps) await deps.coordinator.stop()
  await target?.cleanup()
  rmSync(root, { recursive: true, force: true })
})

it('returns ok from the real agent/selfTest endpoint when the Agent replies through the real RPC', async () => {
  const response = await fetch(`${base}/api/agent/selfTest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
    body: JSON.stringify({ agentId: 1 }),
  })
  const body = (await response.json()) as Record<string, unknown>
  expect(response.status).toBe(200)
  expect(body).toMatchObject({
    ok: true,
    agentComment: '收到',
    commentObserved: true,
    turnCompleted: true,
    terminalClosed: true,
    statusAcked: true,
    relayDrained: true,
  })
  // 评论是 Agent 用真实 RPC 发的；权限若被拒会在这里暴露（端点则会失败）。
  expect(commentStatus).toBe(200)
})
