import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
const attachmentDir = join(process.cwd(), '..', 'tmp', 'secret-encryption-attachments')

beforeAll(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('secret_encryption')
  humanToken = await seedHumanSession(target.database, 'secret-encryption', { isSuperAdmin: true })
  const deps = createServerDependencies(target.database, {
    daemonTransport: createTestDaemonTransport(target.database),
    publicUrl: 'https://center.example.test',
    attachmentDir,
  })
  const app = buildApp({ deps, router: createRouter() })
  server = createServer(toNodeHandler(app))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  base = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await target.cleanup()
  rmSync(attachmentDir, { recursive: true, force: true })
})

async function rpc(method: string, params: unknown = {}) {
  const response = await fetch(`${base}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...humanHeaders(humanToken) },
    body: JSON.stringify(params),
  })
  return { response, body: (await response.json()) as Record<string, unknown> }
}

describe('SEC-01 secret encryption', () => {
  it('encrypts credential envText and files at rest while returning plaintext', async () => {
    const created = await rpc('credential/create', {
      scope: 'personal',
      name: 'sec01-cred',
      envText: 'TOKEN=super-secret',
      files: [{ name: 'key.pem', content: 'file-secret', contentEncoding: 'utf8' }],
    })
    expect(created.response.status).toBe(200)
    const id = Number(created.body.id)

    const stored = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "id"=$1',
      [id],
    )
    expect(stored?.envText).toMatch(/^enc:aes:/)
    expect(stored?.envText).not.toContain('super-secret')
    const storedFile = await target.one<{ content: string }>(
      'SELECT "content" FROM "credentialFiles" WHERE "credentialId"=$1',
      [id],
    )
    expect(storedFile?.content).toMatch(/^enc:aes:/)

    const detail = await rpc('credential/get', { id })
    expect(detail.body).not.toHaveProperty('envText')
    expect((detail.body.files as Array<Record<string, unknown>>)[0]).not.toHaveProperty('content')
    const revealed = await rpc('credential/reveal', { id })
    expect(revealed.body.envText).toBe('TOKEN=super-secret')
    expect((revealed.body.files as Array<Record<string, unknown>>)[0]?.content).toBe('file-secret')

    const list = await rpc('credential/list', {})
    const item = (list.body.items as Array<Record<string, unknown>>).find((x) => x.id === id)
    expect(item?.envConfigured).toBe(true)

    const empty = await rpc('credential/create', { scope: 'personal', name: 'sec01-empty' })
    const emptyId = Number(empty.body.id)
    const list2 = await rpc('credential/list', {})
    expect(
      (list2.body.items as Array<Record<string, unknown>>).find((x) => x.id === emptyId)
        ?.envConfigured,
    ).toBe(false)
  })

  it('encrypts provider apiKey at rest and decrypts it on read', async () => {
    const created = await rpc('modelProvider/create', {
      name: 'sec01-provider',
      apiKey: 'sk-provider-secret',
      openaiUrl: 'https://api.example.test/v1',
      models: [{ id: 'gpt-test' }],
    })
    expect(created.response.status).toBe(200)
    const id = Number(created.body.id)
    expect(created.body).not.toHaveProperty('apiKey')
    expect(created.body.hasApiKey).toBe(true)

    const stored = await target.one<{ apiKey: string }>(
      'SELECT "apiKey" FROM "modelProviders" WHERE "id"=$1',
      [id],
    )
    expect(stored?.apiKey).toMatch(/^enc:aes:/)
    const got = await rpc('modelProvider/get', { id })
    expect(got.body).not.toHaveProperty('apiKey')
    expect((await rpc('modelProvider/reveal', { id })).body.apiKey).toBe('sk-provider-secret')
  })

  it('encrypts serverConfig value at rest and returns plaintext', async () => {
    const updated = await rpc('serverConfig/update', {
      entries: [
        { key: 'BEECODEAI_SERVER_MEILISEARCH_URL', value: 'http://meili.internal:7700' },
        { key: 'BEECODEAI_SERVER_MEILISEARCH_API_KEY', value: 'meili-secret' },
      ],
    })
    expect(updated.response.status).toBe(200)
    const rows = await target.query<{ key: string; value: string }>(
      'SELECT "key","value" FROM "serverConfigs"',
    )
    for (const row of rows) {
      expect(row.value).toMatch(/^enc:aes:/)
    }
    const listed = await rpc('serverConfig/list', {})
    const items = listed.body.items as Array<Record<string, unknown>>
    expect(items.find((x) => x.key === 'BEECODEAI_SERVER_MEILISEARCH_API_KEY')?.value).toBe(
      'meili-secret',
    )
    expect(items.find((x) => x.key === 'BEECODEAI_SERVER_MEILISEARCH_URL')?.value).toBe(
      'http://meili.internal:7700',
    )
  })

  it('encrypts computer enrollment code and token at rest while issuing plaintext', async () => {
    const created = await rpc('computer/create', { name: 'sec01-computer' })
    const computerId = Number(created.body.computerId)
    const install = await rpc('computer/installConfig', { id: computerId })
    const encoded = String(install.body.installOptions[0].daemonInstallConfig).slice(
      'beecodeai_'.length,
    )
    const config = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as {
      enrollmentCode: string
    }
    expect(config.enrollmentCode).toMatch(/^[A-Za-z0-9_-]{12}$/)
    const storedCode = await target.one<{ enrollmentCode: string }>(
      'SELECT "enrollmentCode" FROM "computers" WHERE "id"=$1',
      [computerId],
    )
    expect(storedCode?.enrollmentCode).toMatch(/^enc:aes:/)

    const enroll = async () => {
      const res = await fetch(`${base}/api/daemon/computer/enroll`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.enrollmentCode}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ computerId }),
      })
      expect(res.status).toBe(200)
      return (await res.json()) as { computerToken: string }
    }
    const first = await enroll()
    expect(first.computerToken).toMatch(new RegExp(`^${computerId}\\.[A-Za-z0-9_-]{43}$`))
    const second = await enroll()
    expect(second.computerToken).not.toBe(first.computerToken)
    const storedToken = await target.one<{ tokenHash: Buffer }>(
      'SELECT "tokenHash" FROM "computers" WHERE "id"=$1',
      [computerId],
    )
    expect(Buffer.from(storedToken!.tokenHash)).toHaveLength(32)
    expect(Buffer.from(storedToken!.tokenHash).toString('hex')).toMatch(/^[0-9a-f]{64}$/)
  })

  it('does not re-encrypt an unchanged value but keeps optimistic concurrency', async () => {
    const created = await rpc('credential/create', {
      scope: 'personal',
      name: 'sec01-update',
      envText: 'SAME=1',
    })
    const id = Number(created.body.id)
    const before = await target.one<{ envText: string; updatedAt: string }>(
      'SELECT "envText","updatedAt" FROM "credentials" WHERE "id"=$1',
      [id],
    )
    const updated = await rpc('credential/update', { id, envText: 'SAME=1' })
    expect(updated.response.status).toBe(200)
    const after = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "id"=$1',
      [id],
    )
    expect(after?.envText).toBe(before?.envText)

    const changed = await rpc('credential/update', { id, envText: 'SAME=2' })
    expect(changed.response.status).toBe(200)
    const after2 = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "id"=$1',
      [id],
    )
    expect(after2?.envText).not.toBe(before?.envText)

    // credential/save 同值重存：并发匹配成功，过期 expectedUpdatedAt 仍 409。
    const detail = await rpc('credential/get', { id })
    const currentUpdatedAt = Number(detail.body.updatedAt)
    const okSave = await rpc('credential/update', {
      id,
      envText: 'SAME=2',
      expectedUpdatedAt: currentUpdatedAt,
    })
    expect(okSave.response.status).toBe(200)
    const staleSave = await rpc('credential/update', {
      id,
      envText: 'SAME=2',
      expectedUpdatedAt: currentUpdatedAt,
    })
    expect(staleSave.response.status).toBe(409)
    expect(staleSave.body.code).toBe('ObjectModified')
  })

  it('fails loud when a non-envelope plaintext is read', async () => {
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['sec01-plaintext', 'PLAIN=1'],
    )
    const row = await target.one<{ id: number }>('SELECT "id" FROM "credentials" WHERE "name"=$1', [
      'sec01-plaintext',
    ])
    const got = await rpc('credential/get', { id: row?.id })
    expect(got.response.status).toBe(500)
    expect(got.body.code).toBe('SecretDecryptFailed')
  })

  it('rejects git urls with embedded credentials', async () => {
    const rejected = await rpc('repo/create', {
      teamId: 1,
      name: 'sec01-git-cred',
      repoType: 'git',
      gitUrl: 'https://user:token@host/repo.git',
    })
    expect(rejected.response.status).toBe(400)
    expect(rejected.body.code).toBe('InvalidParams')
    const rejectedSsh = await rpc('repo/create', {
      teamId: 1,
      name: 'sec01-git-ssh-pass',
      repoType: 'git',
      gitUrl: 'ssh://user:pass@host/repo.git',
    })
    expect(rejectedSsh.response.status).toBe(400)
    const okSsh = await rpc('repo/create', {
      teamId: 1,
      name: 'sec01-git-ssh-ok',
      repoType: 'git',
      gitUrl: 'ssh://git@host/repo.git',
    })
    expect(okSsh.response.status).toBe(200)
    const okScp = await rpc('repo/create', {
      teamId: 1,
      name: 'sec01-git-scp-ok',
      repoType: 'git',
      gitUrl: 'git@host:repo.git',
    })
    expect(okScp.response.status).toBe(200)
  })
})
