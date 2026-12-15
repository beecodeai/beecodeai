import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { computerTokenHash } from '../../src/computer-token.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport, setTestDaemonEndpoint } from '../fixtures/daemon-transport.js'
import { seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

const INSTALLED = '20261002000001-aaaaaaaaaaaa'
const LATEST = '20261002000002-bbbbbbbbbbbb'
const SHA256 = 'a'.repeat(64)
const TOKEN_SUFFIX = 'A'.repeat(43)
const INSTANCE_ID = '11111111-1111-4111-8111-111111111111'

interface AuditRow {
  actorType: string
  actorUserId: number | null
  actorAgentId: number | null
  actorName: string | null
  action: string
  targetType: string
  targetId: string | null
  targetName: string | null
  outcome: string
  errorCode: string | null
  sourceIp: string | null
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  requestId: string | null
}

describe.sequential('audit device & agent end-to-end', () => {
  let root = ''
  let artifacts = ''
  let target: OpenTestDatabase
  let deps: ServerDependencies
  let app: ReturnType<typeof buildApp>
  let daemon: Server
  let daemonBase = ''
  let ownerId = 0
  let ownerName = ''
  let humanToken = ''
  let daemonHandler: (path: string) => { status?: number; body: unknown } = () => ({
    body: { installing: true },
  })

  function writeMetadata(buildId: string): void {
    const dir = join(artifacts, buildId)
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'metadata.json'),
      JSON.stringify({
        schemaVersion: 2,
        buildId,
        gitSha: 'f'.repeat(40),
        createdAt: 1,
        files: [
          {
            kind: 'daemon',
            platform: 'linux',
            arch: 'x64',
            file: 'beecodeai-linux-x64',
            format: 'raw',
            sha256: SHA256,
            size: 1,
            storedFile: 'beecodeai-linux-x64',
            storedSize: 1,
            storedSha256: SHA256,
          },
        ],
      }),
    )
  }

  async function post(
    method: string,
    body: unknown,
    options: { requestId?: string; sourceIp?: string; token?: string; authorization?: string } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (options.requestId !== undefined) headers['x-request-id'] = options.requestId
    if (options.sourceIp !== undefined) headers['x-beecodeai-client-ip'] = options.sourceIp
    if (options.token !== undefined) headers.authorization = 'Bearer ' + options.token
    if (options.authorization !== undefined) headers.authorization = options.authorization
    const response = await app.request('/api/' + method, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  async function auditRows(action: string): Promise<AuditRow[]> {
    return target.query<AuditRow>(
      'SELECT "actorType","actorUserId","actorAgentId","actorName","action","targetType","targetId","targetName","outcome","errorCode","sourceIp","before","after","requestId" FROM "auditEvents" WHERE action = $1 ORDER BY id',
      [action],
    )
  }

  async function leakedCount(secret: string): Promise<number> {
    const rows = await target.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM "auditEvents" WHERE to_jsonb("auditEvents")::text LIKE $1',
      ['%' + secret + '%'],
    )
    return rows[0]?.count ?? -1
  }

  async function createComputer(name: string): Promise<number> {
    const result = await post('computer/create', { name }, { token: humanToken })
    expect(result.status).toBe(200)
    return result.body.computerId as number
  }

  async function installCode(computerId: number): Promise<string> {
    const result = await post('computer/installConfig', { id: computerId }, { token: humanToken })
    expect(result.status).toBe(200)
    const encoded = result.body.installOptions[0].daemonInstallConfig as string
    const decoded = JSON.parse(
      Buffer.from(encoded.replace('beecodeai_', ''), 'base64url').toString('utf8'),
    ) as { enrollmentCode: string }
    return decoded.enrollmentCode
  }

  async function createEnrolledComputer(name: string): Promise<number> {
    const id = await createComputer(name)
    await target.query(
      'UPDATE "computers" SET "instanceId"=$1, "tokenHash"=$2, "platform"=$3, "arch"=$4 WHERE id=$5',
      [INSTANCE_ID, computerTokenHash(id + '.' + TOKEN_SUFFIX), 'linux', 'x64', id],
    )
    setTestDaemonEndpoint(id, daemonBase)
    await encryptSeededSecrets(target.database.orm)
    return id
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'audit-device-'))
    artifacts = join(root, 'artifacts')
    mkdirSync(artifacts, { recursive: true })
    process.env.BEECODEAI_SERVER_ARTIFACTS_DIR = artifacts
    writeMetadata(INSTALLED)
    writeMetadata(LATEST)

    daemon = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const result = daemonHandler(req.url ?? '')
      res.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(result.body))
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', () => resolve()))
    const address = daemon.address()
    if (!address || typeof address === 'string') throw new Error('daemon address')
    daemonBase = 'http://127.0.0.1:' + address.port

    target = await openTestDatabase('audit_device')
    humanToken = await seedHumanSession(target.database, 'audit-device')
    const owner = await target.one<{ id: number; displayName: string }>(
      'SELECT id, "displayName" FROM users LIMIT 1',
    )
    if (!owner) throw new Error('missing owner')
    ownerId = owner.id
    ownerName = owner.displayName

    deps = createServerDependencies(target.database, {
      daemonTransport: createTestDaemonTransport(target.database),
      publicUrl: 'http://center.test',
      internalUrl: 'http://center.test',
      attachmentDir: join(root, 'attachments'),
    })
    app = buildApp({ deps, router: createRouter() })
  })

  afterAll(async () => {
    delete process.env.BEECODEAI_SERVER_ARTIFACTS_DIR
    if (daemon) await new Promise<void>((resolve) => daemon.close(() => resolve()))
    if (root) rmSync(root, { recursive: true, force: true })
    await target?.cleanup()
  })

  beforeEach(async () => {
    daemonHandler = () => ({ body: { installing: true } })
    await target.query('DELETE FROM "auditEvents"')
  })

  it('records computer/create once with the human actor and snapshot name', async () => {
    const result = await post(
      'computer/create',
      { name: 'C-create' },
      { token: humanToken, requestId: 'req-create', sourceIp: '203.0.113.1' },
    )
    expect(result.status).toBe(200)
    const id = result.body.computerId as number
    const rows = await auditRows('computer/create')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorAgentId: null,
      actorName: ownerName,
      targetType: 'computer',
      targetId: String(id),
      targetName: 'C-create',
      outcome: 'success',
      errorCode: null,
      requestId: 'req-create',
      sourceIp: '203.0.113.1',
    })
    expect(rows[0]?.after).toEqual({ name: 'C-create', ownerUserId: ownerId })
  })

  it('records computer/installConfig as issued and never stores the enrollment code', async () => {
    const id = await createComputer('C-install')
    const code = await installCode(id)
    const rows = await auditRows('computer/installConfig')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'computer',
      targetId: String(id),
      targetName: 'C-install',
      outcome: 'success',
    })
    expect(rows[0]?.after).toEqual({ issued: true })
    expect(await leakedCount(code)).toBe(0)
  })

  it('records daemon/computer/enroll once with the owner actor and no code/token', async () => {
    const id = await createComputer('C-enroll')
    const code = await installCode(id)
    const result = await post(
      'daemon/computer/enroll',
      { computerId: id },
      { authorization: 'Bearer ' + code, requestId: 'req-enroll', sourceIp: '203.0.113.2' },
    )
    expect(result.status).toBe(200)
    const token = result.body.computerToken as string
    const rows = await auditRows('daemon/computer/enroll')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      actorAgentId: null,
      actorName: ownerName,
      targetType: 'computer',
      targetId: String(id),
      targetName: 'C-enroll',
      outcome: 'success',
      requestId: 'req-enroll',
      sourceIp: '203.0.113.2',
    })
    expect(rows[0]?.after).toEqual({})
    expect(await leakedCount(code)).toBe(0)
    expect(await leakedCount(token)).toBe(0)
  })

  it('records an anonymous failure for an invalid enrollment code with the computer target', async () => {
    const id = await createComputer('C-enroll-fail')
    const wrong = 'zzzzzzzzzzzz'
    const result = await post(
      'daemon/computer/enroll',
      { computerId: id },
      { authorization: 'Bearer ' + wrong },
    )
    expect(result.status).toBe(401)
    expect(result.body.code).toBe('EnrollmentCodeInvalid')
    const rows = await auditRows('daemon/computer/enroll')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'anonymous',
      actorUserId: null,
      actorAgentId: null,
      targetType: 'computer',
      targetId: String(id),
      outcome: 'failure',
      errorCode: 'EnrollmentCodeInvalid',
    })
    expect(await leakedCount(wrong)).toBe(0)
  })

  it('records computer/upgradeDaemon once when the upgrade is accepted', async () => {
    const id = await createComputer('C-up')
    await target.query(
      'UPDATE "computers" SET "daemonInstalledBuildId"=$1, "platform"=$2, "arch"=$3 WHERE id=$4',
      [INSTALLED, 'linux', 'x64', id],
    )
    const result = await post('computer/upgradeDaemon', { id }, { token: humanToken })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ accepted: true, buildId: LATEST })
    const rows = await auditRows('computer/upgradeDaemon')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      targetType: 'computer',
      targetId: String(id),
      outcome: 'success',
    })
    expect(rows[0]?.after).toEqual({ targetBuildId: LATEST, accepted: true })
  })

  it('records AlreadyUpToDate once as a failure', async () => {
    const id = await createComputer('C-uptodate')
    await target.query(
      'UPDATE "computers" SET "daemonInstalledBuildId"=$1, "platform"=$2, "arch"=$3 WHERE id=$4',
      [LATEST, 'linux', 'x64', id],
    )
    const result = await post('computer/upgradeDaemon', { id }, { token: humanToken })
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('AlreadyUpToDate')
    const rows = await auditRows('computer/upgradeDaemon')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      targetType: 'computer',
      targetId: String(id),
      outcome: 'failure',
      errorCode: 'AlreadyUpToDate',
    })
  })

  it('records computer/runtimeInstall once on daemon acceptance', async () => {
    const id = await createEnrolledComputer('C-rt')
    const result = await post(
      'computer/runtimeInstall',
      { id, runtimeType: 'claude' },
      { token: humanToken, requestId: 'req-rt' },
    )
    expect(result.status).toBe(200)
    const rows = await auditRows('computer/runtimeInstall')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      targetType: 'computer',
      targetId: String(id),
      targetName: 'C-rt',
      outcome: 'success',
      requestId: 'req-rt',
    })
    expect(rows[0]?.after).toEqual({ runtimeType: 'claude', installing: true })
  })

  it('records a failure when the daemon rejects runtimeInstall', async () => {
    daemonHandler = () => ({ status: 409, body: { code: 'ToolBusy', message: 'ToolBusy' } })
    const id = await createEnrolledComputer('C-rt-busy')
    const result = await post(
      'computer/runtimeInstall',
      { id, runtimeType: 'claude' },
      { token: humanToken },
    )
    expect(result.status).toBe(409)
    expect(result.body.code).toBe('ToolBusy')
    const rows = await auditRows('computer/runtimeInstall')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      targetType: 'computer',
      targetId: String(id),
      outcome: 'failure',
      errorCode: 'ToolBusy',
    })
  })

  it('fails closed when the runtimeInstall audit insert fails', async () => {
    const id = await createEnrolledComputer('C-rt-failclosed')
    await target.query('ALTER TABLE "auditEvents" RENAME TO "auditEvents_tmp"')
    try {
      const result = await post(
        'computer/runtimeInstall',
        { id, runtimeType: 'claude' },
        { token: humanToken },
      )
      expect(result.status).toBe(500)
      expect(result.body.code).toBe('InternalError')
    } finally {
      await target.query('ALTER TABLE "auditEvents_tmp" RENAME TO "auditEvents"')
    }
    expect(await auditRows('computer/runtimeInstall')).toHaveLength(0)
  })

  it('records agent/create once with the binding fields', async () => {
    const computerId = await createComputer('C-agent')
    const result = await post(
      'agent/create',
      { name: 'A1', computerId, runtimeType: 'claude' },
      { token: humanToken },
    )
    expect(result.status).toBe(200)
    const id = result.body.id as number
    const rows = await auditRows('agent/create')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'agent',
      targetId: String(id),
      targetName: 'A1',
      outcome: 'success',
    })
    expect(rows[0]?.after).toEqual({
      name: 'A1',
      computerId,
      runtimeType: 'claude',
      providerId: null,
      modelId: null,
      toolsMode: null,
      contextCompactionPercent: null,
    })
  })

  it('records agent/update with only changed fields and skips an unchanged value', async () => {
    const computerId = await createComputer('C-agent-up')
    const created = await post(
      'agent/create',
      { name: 'A-old', computerId, runtimeType: 'claude' },
      { token: humanToken },
    )
    const id = created.body.id as number
    await target.query('DELETE FROM "auditEvents"')

    const changed = await post('agent/update', { id, name: 'A-new' }, { token: humanToken })
    expect(changed.status).toBe(200)
    const rows = await auditRows('agent/update')
    expect(rows).toHaveLength(1)
    expect(rows[0]?.before).toEqual({ name: 'A-old' })
    expect(rows[0]?.after).toEqual({ name: 'A-new' })

    await target.query('DELETE FROM "auditEvents"')
    const same = await post('agent/update', { id, name: 'A-new' }, { token: humanToken })
    expect(same.status).toBe(200)
    expect(await auditRows('agent/update')).toHaveLength(0)
  })

  it('records agent/delete once with the pre-delete name and computer', async () => {
    const computerId = await createComputer('C-agent-del')
    const created = await post(
      'agent/create',
      { name: 'A-del', computerId, runtimeType: 'claude' },
      { token: humanToken },
    )
    const id = created.body.id as number
    await target.query('DELETE FROM "auditEvents"')
    const result = await post('agent/delete', { id }, { token: humanToken })
    expect(result.status).toBe(200)
    const rows = await auditRows('agent/delete')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'agent',
      targetId: String(id),
      targetName: 'A-del',
      outcome: 'success',
    })
    expect(rows[0]?.before).toEqual({ name: 'A-del', computerId })
  })

  it('records computer/delete once with the original name and owner', async () => {
    const id = await createComputer('C-del')
    await target.query('DELETE FROM "auditEvents"')
    const result = await post('computer/delete', { id }, { token: humanToken })
    expect(result.status).toBe(200)
    const rows = await auditRows('computer/delete')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      actorType: 'user',
      actorUserId: ownerId,
      targetType: 'computer',
      targetId: String(id),
      targetName: 'C-del',
      outcome: 'success',
    })
    expect(rows[0]?.before).toEqual({ name: 'C-del', ownerUserId: ownerId })
  })
})
