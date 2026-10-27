import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { AGENT_RUNTIME_TYPES } from '../../src/schemas/runtime-types.js'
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

  it('已软删电脑对 member 不可读：get/status 404，list 始终排除（含旧 includeDeleted 参数）', async () => {
    const deletedId = await createOwnedComputer('Deleted laptop')
    const activeId = await createOwnedComputer('Active laptop')
    expect((await rpc('computer/delete', { id: deletedId }, ownerToken)).response.status).toBe(200)

    for (const method of ['computer/get', 'computer/status'] as const) {
      const result = await rpc(method, { id: deletedId }, memberToken)
      expect(result.response.status, method).toBe(404)
      expect(result.body, method).toMatchObject({
        code: 'ComputerNotFound',
        data: { computerId: deletedId },
      })
    }

    const ids = (body: Record<string, unknown>) =>
      (body.items as Array<{ id: number }>).map((item) => item.id)
    const list = await rpc('computer/list', {}, memberToken)
    expect(list.response.status).toBe(200)
    expect(ids(list.body)).toEqual([activeId])

    // 旧客户端仍可能传 includeDeleted；schema 已移除该键，zod strip 后仍始终排除软删。
    const legacy = await rpc('computer/list', { includeDeleted: true }, memberToken)
    expect(legacy.response.status).toBe(200)
    expect(ids(legacy.body)).toEqual([activeId])

    // 正常电脑的详情/状态/列表不回归。
    expect((await rpc('computer/get', { id: activeId }, memberToken)).body).toMatchObject({
      id: activeId,
    })
    expect((await rpc('computer/status', { id: activeId }, memberToken)).body).toMatchObject({
      ok: true,
      computerId: activeId,
      online: false,
    })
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

  it('MANAGED_RUNTIME_TYPES 覆盖全部受管 Runtime', () => {
    expect(AGENT_RUNTIME_TYPES.length).toBe(10)
  })

  it('runtimeInfo schema：入站容忍老 daemon 的 name，出站不再提供 name', () => {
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
    // 入站宽进：老 daemon 的 name 不报错，但 strip 丢弃（Server 不读取）。
    expect(
      runtimeInfoResponse.parse({ items: [{ ...item, name: 'Claude Code' }] }).items[0].name,
    ).toBeUndefined()
    expect(runtimeInfoClientResponse.parse({ items: [item] }).items[0]).toMatchObject({
      type: 'claude',
    })
  })

  it('agent list/get hides an agent whose computer was soft-deleted', async () => {
    const computerId = await createOwnedComputer('Dirty computer')
    const created = await rpc(
      'agent/create',
      { name: 'dirty-agent', computerId, runtimeType: 'claude' },
      ownerToken,
    )
    expect(created.response.status).toBe(200)
    const agentId = Number(created.body.id)
    await target.client.query('UPDATE "computers" SET "deletedAt"=1 WHERE "id"=$1', [computerId])

    const list = await rpc('agent/list', { view: 'overview' }, ownerToken)
    const ids = (list.body.items as Array<{ id: number }>).map((item) => item.id)
    expect(ids).not.toContain(agentId)
    expect((await rpc('agent/get', { id: agentId }, ownerToken)).response.status).toBe(404)
  })

  it('agent list does not expose a deleted provider name', async () => {
    const computerId = await createOwnedComputer('Provider computer')
    const provider = await rpc(
      'modelProvider/create',
      {
        name: 'gone-provider',
        apiKey: 'test-key',
        anthropicUrl: 'https://api.example.test',
        models: [{ id: 'gone-model' }],
      },
      ownerToken,
    )
    expect(provider.response.status).toBe(200)
    const providerId = Number(provider.body.id)
    const created = await rpc(
      'agent/create',
      {
        name: 'provider-agent',
        computerId,
        runtimeType: 'claude',
        providerId,
        modelId: 'gone-model',
        modelApi: 'anthropic.messages',
      },
      ownerToken,
    )
    expect(created.response.status).toBe(200)
    const agentId = Number(created.body.id)
    expect(
      (await rpc('modelProvider/delete', { id: providerId }, ownerToken)).response.status,
    ).toBe(200)

    const list = await rpc('agent/list', { view: 'overview' }, ownerToken)
    const item = (list.body.items as Array<Record<string, unknown>>).find(
      (row) => Number(row.id) === agentId,
    )
    expect(item).toMatchObject({ providerId, modelProviderName: null })
    expect(item?.modelName).toBe('gone-model')
    const providerRow = await target.one<{ name: string }>(
      'SELECT "name" FROM "modelProviders" WHERE "id"=$1',
      [providerId],
    )
    expect(providerRow?.name).toBe('gone-provider')
  })
})
