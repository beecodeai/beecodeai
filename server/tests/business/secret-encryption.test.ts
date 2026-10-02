import { mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { createServerDependencies } from '../../src/dependencies.js'
import { toNodeHandler } from '../../src/http-bridge.js'
import { createRouter } from '../../src/router-setup.js'
import { createSecretBox } from '../../src/secret-box.js'
import { encryptExistingSecrets, verifyExistingSecrets } from '../../src/secret-migration.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { humanHeaders, seedHumanSession } from '../fixtures/human-session.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let server: Server
let base: string
let target: OpenTestDatabase
let humanToken: string
let secretBox: ReturnType<typeof createSecretBox>
const attachmentDir = join(process.cwd(), '..', 'tmp', 'secret-encryption-attachments')

beforeAll(async () => {
  mkdirSync(attachmentDir, { recursive: true })
  target = await openTestDatabase('secret_encryption')
  humanToken = await seedHumanSession(target.database, 'secret-encryption', { isSuperAdmin: true })
  secretBox = createSecretBox()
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

    const empty = await rpc('credential/create', { name: 'sec01-empty' })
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
    const encoded = String(install.body.daemonInstallConfig).slice('beecodeai_'.length)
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
    expect((await enroll()).computerToken).toBe(first.computerToken)
    const storedToken = await target.one<{ computerToken: string }>(
      'SELECT "computerToken" FROM "computers" WHERE "id"=$1',
      [computerId],
    )
    expect(storedToken?.computerToken).toMatch(/^enc:aes:/)
  })

  it('does not re-encrypt an unchanged value but keeps optimistic concurrency', async () => {
    const created = await rpc('credential/create', { name: 'sec01-update', envText: 'SAME=1' })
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
    const okSave = await rpc('credential/save', {
      id,
      envText: 'SAME=2',
      expectedUpdatedAt: currentUpdatedAt,
    })
    expect(okSave.response.status).toBe(200)
    const staleSave = await rpc('credential/save', {
      id,
      envText: 'SAME=2',
      expectedUpdatedAt: currentUpdatedAt,
    })
    expect(staleSave.response.status).toBe(409)
    expect(staleSave.body.code).toBe('ObjectModified')
  })

  it('migrates existing plaintext across both key shapes and batches, is idempotent, and verifies', async () => {
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['sec01-legacy-cred', 'LEGACY=1'],
    )
    // varchar 主键（serverConfigs）路径：value 不是主键列，必须能正确 keyset/CAS。
    await target.query(
      'INSERT INTO "serverConfigs" ("key","value","updatedAt","updatedByUserId") VALUES ($1,$2,1,1)',
      ['legacy.config', 'legacy-value'],
    )
    // 跨批（>500）覆盖 keyset 分页的批边界。
    await target.query(
      `INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt")
       SELECT 'sec01-batch-' || g, 1, 'BULK=' || g, 1, 1 FROM generate_series(1, 600) g`,
    )
    const first = await encryptExistingSecrets(target.database.orm, secretBox, { apply: true })
    expect(first.plaintext).toBeGreaterThan(600)
    const second = await encryptExistingSecrets(target.database.orm, secretBox, { apply: true })
    expect(second.plaintext).toBe(0)
    expect(second.encryptedNow).toBe(0)
    await verifyExistingSecrets(target.database.orm, secretBox)

    const stored = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "name"=$1',
      ['sec01-legacy-cred'],
    )
    expect(secretBox.open('credentials:envText', String(stored?.envText))).toBe('LEGACY=1')
    const storedConfig = await target.one<{ value: string }>(
      'SELECT "value" FROM "serverConfigs" WHERE "key"=$1',
      ['legacy.config'],
    )
    expect(storedConfig?.value).toMatch(/^enc:aes:/)
    expect(secretBox.open('serverConfigs:value', String(storedConfig?.value))).toBe('legacy-value')
    const stillPlaintext = await target.one<{ count: number }>(
      `SELECT count(*)::int AS count FROM "credentials" WHERE "envText" NOT LIKE 'enc:%' AND "envText" <> ''`,
    )
    expect(stillPlaintext?.count).toBe(0)
  })

  it('never re-seals an unknown scheme as plaintext', async () => {
    await target.query(
      'INSERT INTO "credentials" ("name","ownerUserId","envText","createdAt","updatedAt") VALUES ($1,1,$2,1,1)',
      ['sec01-bad-scheme', 'enc:sm4:aaaa:bbbb:cccc'],
    )
    await expect(
      encryptExistingSecrets(target.database.orm, secretBox, { apply: true }),
    ).rejects.toThrow(/unknown scheme/)
    const stored = await target.one<{ envText: string }>(
      'SELECT "envText" FROM "credentials" WHERE "name"=$1',
      ['sec01-bad-scheme'],
    )
    // 保持原样，绝不能被当成明文再加密（双重加密）。
    expect(stored?.envText).toBe('enc:sm4:aaaa:bbbb:cccc')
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
      name: 'sec01-git-cred',
      repoType: 'git',
      gitUrl: 'https://user:token@host/repo.git',
    })
    expect(rejected.response.status).toBe(400)
    expect(rejected.body.code).toBe('InvalidParams')
    const rejectedSsh = await rpc('repo/create', {
      name: 'sec01-git-ssh-pass',
      repoType: 'git',
      gitUrl: 'ssh://user:pass@host/repo.git',
    })
    expect(rejectedSsh.response.status).toBe(400)
    const okSsh = await rpc('repo/create', {
      name: 'sec01-git-ssh-ok',
      repoType: 'git',
      gitUrl: 'ssh://git@host/repo.git',
    })
    expect(okSsh.response.status).toBe(200)
    const okScp = await rpc('repo/create', {
      name: 'sec01-git-scp-ok',
      repoType: 'git',
      gitUrl: 'git@host:repo.git',
    })
    expect(okScp.response.status).toBe(200)
  })
})
