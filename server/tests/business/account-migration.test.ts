import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../../src/db/database.js'
import { sha256 } from '../../src/hash.js'
import { HumanAuthService, hashHumanPassword } from '../../src/human-auth.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const migrationDir = join(import.meta.dirname, '../../drizzle')

async function applySql(client: Client, filename: string): Promise<void> {
  await client.query(await readFile(join(migrationDir, filename), 'utf8'))
}

async function connect(target: TestDatabase): Promise<Client> {
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  return client
}

describe.sequential('0003 account migration data transform', () => {
  let target: TestDatabase | undefined

  afterEach(async () => {
    await target?.drop()
    target = undefined
  })

  it('strips the internal domain, preserves real emails, and keeps invite/reset codes usable', async () => {
    target = await createTestDatabase('account_migration_ok')
    const client = await connect(target)
    try {
      await applySql(client, '0000_canonical-postgresql.sql')
      await applySql(client, '0001_session_event_scope.sql')
      await applySql(client, '0002_gitea_sync_outbox.sql')

      const adminPassword = 'admin-password'
      const realPassword = 'real-password'
      const [admin] = await client
        .query<{ id: number }>(
          `INSERT INTO users (email, "displayName", status, "passwordHash", "isSuperAdmin", "createdAt", "updatedAt")
         VALUES ('admin@beecodeai.local', '管理员', 'active', $1, true, 1, 1) RETURNING id`,
          [await hashHumanPassword(adminPassword)],
        )
        .then((result) => result.rows)
      if (!admin) throw new Error('admin insert returned no row')
      const [real] = await client
        .query<{ id: number }>(
          `INSERT INTO users (email, "displayName", status, "passwordHash", "isSuperAdmin", "createdAt", "updatedAt")
         VALUES ('real@example.test', '真实邮箱', 'active', $1, false, 1, 1) RETURNING id`,
          [await hashHumanPassword(realPassword)],
        )
        .then((result) => result.rows)
      if (!real) throw new Error('real email insert returned no row')

      const inviteCode = 'INVITE123456'
      const resetCode = 'RESET1234567'
      await client.query(
        `INSERT INTO "accountActions" ("actionType", email, "userId", "codeHash", "expiresAt", "createdByUserId", "createdAt")
         VALUES ('invite', 'invitee@beecodeai.local', NULL, $1, $2, $3, 1),
                ('password_reset', 'real@example.test', $4, $5, $2, $3, 1)`,
        [sha256(inviteCode), Date.now() + 86_400_000, admin.id, real.id, sha256(resetCode)],
      )

      await client.query('BEGIN')
      await applySql(client, '0003_account_identifier.sql')
      await client.query('COMMIT')
      // 服务层用的是最新 schema：0003 之后的迁移也要应用（例如 auditEvents 后来加的程序令牌列）。
      for (const file of [
        '0004_memory_quote_source_idempotency.sql',
        '0005_add_computer_observations.sql',
        '0006_cloud_manifest.sql',
        '0007_program_tokens.sql',
      ])
        await applySql(client, file)

      const accounts = await client.query<{ account: string }>(
        'SELECT account FROM users ORDER BY account',
      )
      expect(accounts.rows.map((row) => row.account)).toEqual(['admin', 'real@example.test'])
      const actionAccounts = await client.query<{ account: string }>(
        'SELECT account FROM "accountActions" ORDER BY "actionType"',
      )
      expect(actionAccounts.rows.map((row) => row.account)).toEqual([
        'invitee',
        'real@example.test',
      ])

      const database = await openDatabase(target.appUrl, { migrate: false })
      try {
        const service = new HumanAuthService(database.orm, {
          publicUrl: 'http://localhost',
          sessionRevocations: new HumanSessionRevocations(),
        })
        await expect(service.login('admin', adminPassword)).resolves.toBeDefined()
        await expect(service.login('real@example.test', realPassword)).resolves.toBeDefined()
        await expect(
          service.completeInvite({
            account: 'invitee',
            inviteCode,
            displayName: '受邀用户',
            password: 'invite-password',
          }),
        ).resolves.toBeDefined()
        await expect(
          service.completePasswordReset({
            account: 'real@example.test',
            resetCode,
            password: 'reset-password',
          }),
        ).resolves.toBeDefined()
        await expect(service.login('real@example.test', 'reset-password')).resolves.toBeDefined()
      } finally {
        await database.close()
      }
    } finally {
      await client.end()
    }
  })

  it('aborts on foo vs foo@beecodeai.local instead of silently merging', async () => {
    target = await createTestDatabase('account_migration_conflict')
    const client = await connect(target)
    try {
      await applySql(client, '0000_canonical-postgresql.sql')
      await applySql(client, '0001_session_event_scope.sql')
      await applySql(client, '0002_gitea_sync_outbox.sql')
      await client.query(
        `INSERT INTO users (email, "displayName", status, "createdAt", "updatedAt")
         VALUES ('foo', 'foo', 'active', 1, 1), ('foo@beecodeai.local', 'foo suffix', 'active', 1, 1)`,
      )

      await client.query('BEGIN')
      await expect(applySql(client, '0003_account_identifier.sql')).rejects.toMatchObject({
        code: '23505',
      })
      await client.query('ROLLBACK')

      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'users' AND column_name IN ('email', 'account')`,
      )
      expect(columns.rows.map((row) => row.column_name)).toEqual(['email'])
      const rows = await client.query<{ email: string }>('SELECT email FROM users ORDER BY email')
      expect(rows.rows.map((row) => row.email)).toEqual(['foo', 'foo@beecodeai.local'])
    } finally {
      await client.end()
    }
  })
})
