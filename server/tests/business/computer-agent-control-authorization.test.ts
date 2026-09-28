import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import {
  AGENT_RUNTIME_TYPES,
  MANAGED_RUNTIME_NAMES,
  MANAGED_RUNTIME_TYPES,
} from '../../src/schemas/runtime-types.js'
import { runtimeInfoClientResponse, runtimeInfoResponse } from '../../src/transient-schemas.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let root: string
let target: OpenTestDatabase
let deps: ServerDependencies
let server: Server
let base: string
let ownerToken: string
let memberToken: string
let superadminToken: string

async function rpc(method: string, body: unknown, token: string) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(token) },
    body: JSON.stringify(body),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'computer-agent-control-'))
  target = await openTestDatabase('computer_agent_control')
  ownerToken = await seedHumanSession(target.database, 'owner')
  memberToken = await seedHumanSession(target.database, 'member')
  superadminToken = await seedHumanSession(target.database, 'superadmin', { isSuperAdmin: true })
  deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    internalUrl: 'http://server.tailnet.test:9630',
    attachmentDir: join(root, 'attachments'),
  })
  server = createServer(toNodeHandler(buildApp({ deps, router: createRouter() }), deps))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function createOwnedComputer(name: string): Promise<number> {
  const created = await rpc('computer/create', { name }, ownerToken)
  expect(created.response.status).toBe(200)
  return created.body.computerId as number
}

describe('Computer/Agent 控制类鉴权（owner + 超管）', () => {
  it('rename：member 403、owner/superadmin 200、缺失/软删 404', async () => {
    const computerId = await createOwnedComputer('Control laptop')
    const denied = await rpc('computer/rename', { id: computerId, name: 'x' }, memberToken)
    expect(denied.response.status).toBe(403)
    expect(denied.body).toMatchObject({ code: 'PermissionDenied' })
    expect(
      (await rpc('computer/rename', { id: computerId, name: 'o' }, ownerToken)).response.status,
    ).toBe(200)
    expect(
      (await rpc('computer/rename', { id: computerId, name: 's' }, superadminToken)).response
        .status,
    ).toBe(200)
    const missing = await rpc('computer/rename', { id: computerId + 999, name: 'm' }, memberToken)
    expect(missing.response.status).toBe(404)
    expect(missing.body).toMatchObject({ code: 'ComputerNotFound' })

    await target.client.query('UPDATE "computers" SET "deletedAt"=$1 WHERE "id"=$2', [
      Date.now(),
      computerId,
    ])
    const deleted = await rpc('computer/rename', { id: computerId, name: 'd' }, memberToken)
    expect(deleted.response.status).toBe(404)
    expect(deleted.body).toMatchObject({ code: 'ComputerNotFound' })
  })

  it('runtimeInfo / resource / modelOptions / selfTest：member 403，且先判权后判可达', async () => {
    const computerId = await createOwnedComputer('Offline laptop')
    // 未 enroll => 离线；非 owner 仍是 403，不是 ComputerOffline(503)
    for (const [method, body] of [
      ['computer/runtimeInfo', { id: computerId }],
      ['computer/resource', { id: computerId }],
      ['agent/modelOptions', { computerId, runtimeType: 'claude' }],
    ] as const) {
      const denied = await rpc(method, body, memberToken)
      expect(denied.response.status, method).toBe(403)
      expect(denied.body.code, method).toBe('PermissionDenied')
    }
  })

  it('agent create/update/delete：member 403、owner 200', async () => {
    const computerId = await createOwnedComputer('Agent laptop')
    const deniedCreate = await rpc(
      'agent/create',
      { name: 'a', computerId, runtimeType: 'claude' },
      memberToken,
    )
    expect(deniedCreate.response.status).toBe(403)

    const created = await rpc(
      'agent/create',
      { name: 'owner-agent', computerId, runtimeType: 'claude' },
      ownerToken,
    )
    expect(created.response.status).toBe(200)
    const agentId = created.body.id as number

    expect(
      (await rpc('agent/update', { id: agentId, name: 'renamed' }, memberToken)).response.status,
    ).toBe(403)
    expect(
      (await rpc('agent/update', { id: agentId, name: 'renamed' }, ownerToken)).response.status,
    ).toBe(200)
    expect((await rpc('agent/delete', { id: agentId }, memberToken)).response.status).toBe(403)
    expect((await rpc('agent/delete', { id: agentId }, ownerToken)).response.status).toBe(200)
  })

  it('逐入口 member 403：skillList/skillRead/runtimeInstall/upgradeDaemon/delete/usage/ccusage/performance/codebuddy/selfTest', async () => {
    const computerId = await createOwnedComputer('Matrix laptop')
    const created = await rpc(
      'agent/create',
      { name: 'matrix-agent', computerId, runtimeType: 'claude' },
      ownerToken,
    )
    expect(created.response.status).toBe(200)
    const agentId = created.body.id as number
    const attemptId = '11111111-1111-4111-8111-111111111111'
    const cases: Array<[string, Record<string, unknown>]> = [
      ['computer/skillList', { id: computerId }],
      ['computer/skillRead', { id: computerId, skillName: 'demo' }],
      ['computer/runtimeInstall', { id: computerId, runtimeType: 'claude' }],
      ['computer/upgradeDaemon', { id: computerId }],
      ['computer/delete', { id: computerId }],
      ['usage/generate', { computerId, days: 7 }],
      ['usage/ccusageStatus', { computerId }],
      ['usage/ccusageInstall', { computerId }],
      ['modelPerformance/summary', { computerId, since: 0, until: 1 }],
      ['modelPerformance/list', { computerId, since: 0, until: 1 }],
      ['codebuddy/authStart', { computerId, attemptId, environment: 'internal' }],
      ['codebuddy/authStatus', { computerId, attemptId }],
      ['codebuddy/authCancel', { computerId, attemptId }],
      ['agent/selfTest', { agentId }],
    ]
    for (const [method, body] of cases) {
      const denied = await rpc(method, body, memberToken)
      expect(denied.response.status, method).toBe(403)
      expect(denied.body.code, method).toBe('PermissionDenied')
    }
  })

  it('MANAGED_RUNTIME_NAMES 覆盖全部类型且 pi = Pi Coding Agent', () => {
    expect(Object.keys(MANAGED_RUNTIME_NAMES).sort()).toEqual([...MANAGED_RUNTIME_TYPES].sort())
    expect(Object.keys(MANAGED_RUNTIME_NAMES).length).toBe(10)
    expect(MANAGED_RUNTIME_NAMES.pi).toBe('Pi Coding Agent')
    expect(AGENT_RUNTIME_TYPES.length).toBe(10)
  })

  it('runtimeInfo schema：入站容忍新旧 daemon（无/有 name），出站要求 name', () => {
    const item = {
      type: 'claude',
      supportsBuiltinModels: true,
      included: true,
      deliveryLevel: 'required' as const,
      execution: 'externalProduct' as const,
      registered: true,
      availability: 'available' as const,
      installable: true,
      installing: false,
    }
    expect(runtimeInfoResponse.parse({ items: [item] }).items[0].name).toBeUndefined()
    expect(
      runtimeInfoResponse.parse({ items: [{ ...item, name: 'Claude Code' }] }).items[0].name,
    ).toBe('Claude Code')
    expect(() => runtimeInfoClientResponse.parse({ items: [item] })).toThrow()
    expect(
      runtimeInfoClientResponse.parse({ items: [{ ...item, name: 'Claude Code' }] }).items[0].name,
    ).toBe('Claude Code')
  })
})
