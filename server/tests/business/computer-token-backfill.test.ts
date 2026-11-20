import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  backfillComputerTokenHashes,
  verifyComputerTokenHashes,
} from '../../src/backfill-computer-token-hash.js'
import { computerTokenHash } from '../../src/computer-token.js'
import type { ServerOrm } from '../../src/db/database.js'
import { computers } from '../../src/db/schema.js'
import { createSecretBox } from '../../src/secret-box.js'
import { SECRET_AAD } from '../../src/secret-fields.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const targets: OpenTestDatabase[] = []
const box = createSecretBox()

function token(id: number, byte: string): string {
  return `${id}.${Buffer.alloc(32, byte).toString('base64url')}`
}

async function fixture(
  count = 1,
): Promise<{ target: OpenTestDatabase; orm: ServerOrm; tokens: string[] }> {
  const target = await openTestDatabase('computer_token_backfill')
  targets.push(target)
  const tokens = Array.from({ length: count }, (_, index) => token(index + 1, String(0xa0 + index)))
  for (const [index, value] of tokens.entries()) {
    await target.database.orm.insert(computers).values({
      id: index + 1,
      ownerUserId: 1,
      name: `C${index + 1}`,
      computerToken: box.seal(SECRET_AAD.computersComputerToken, value),
      createdAt: 1,
      updatedAt: 1,
    })
  }
  return { target, orm: target.database.orm, tokens }
}

async function stored(orm: ServerOrm, id: number) {
  const [row] = await orm
    .select({ computerToken: computers.computerToken, tokenHash: computers.tokenHash })
    .from(computers)
    .where(eq(computers.id, id))
  return row!
}

afterEach(async () => {
  await Promise.all(targets.splice(0).map((target) => target.cleanup()))
})

describe('computer token hash backfill', () => {
  it('hashes legacy encrypted tokens into tokenHash and is idempotent', async () => {
    const { orm, tokens } = await fixture()
    expect(await verifyComputerTokenHashes(orm)).toEqual({ total: 1, legacy: 1, missing: 1 })

    const first = await backfillComputerTokenHashes(orm, box)
    expect(first).toMatchObject({ total: 1, legacy: 1, missing: 0, filled: 1, failed: [] })
    const row = await stored(orm, 1)
    expect(Buffer.from(row.tokenHash!)).toEqual(computerTokenHash(tokens[0]!))
    expect(row.computerToken).toMatch(/^enc:aes:/)
    expect(await verifyComputerTokenHashes(orm)).toEqual({ total: 1, legacy: 1, missing: 0 })

    const second = await backfillComputerTokenHashes(orm, box)
    expect(second).toMatchObject({ alreadyHashed: 1, filled: 0, failed: [] })
    expect(Buffer.from((await stored(orm, 1)).tokenHash!)).toEqual(computerTokenHash(tokens[0]!))
  })

  it('does not overwrite a hash written by a re-enrollment after PR1', async () => {
    const { orm } = await fixture()
    const reenrolled = '1.' + 'C'.repeat(43)
    await orm
      .update(computers)
      .set({ tokenHash: computerTokenHash(reenrolled) })
      .where(eq(computers.id, 1))

    const report = await backfillComputerTokenHashes(orm, box)
    expect(report.filled).toBe(0)
    expect(Buffer.from((await stored(orm, 1)).tokenHash!)).toEqual(computerTokenHash(reenrolled))
    // 旧 token 仍在迁移列里，但不会被写回摘要。
    expect((await stored(orm, 1)).computerToken).not.toBeNull()
  })

  it('fills valid rows and reports failed ones by computerId without failing the run', async () => {
    const { orm } = await fixture(2)
    await orm.update(computers).set({ computerToken: 'enc:aes:broken' }).where(eq(computers.id, 2))

    const report = await backfillComputerTokenHashes(orm, box)
    expect(report.filled).toBe(1)
    expect(report.failed).toEqual([{ computerId: 2, reason: expect.any(String) }])
    expect((await stored(orm, 1)).tokenHash).not.toBeNull()
    expect((await stored(orm, 2)).tokenHash).toBeNull()
    expect(await verifyComputerTokenHashes(orm)).toMatchObject({ missing: 1 })
  })

  it('accepts a legacy plaintext token value', async () => {
    const { orm } = await fixture()
    const plaintext = token(1, 'D')
    await orm.update(computers).set({ computerToken: plaintext }).where(eq(computers.id, 1))
    const report = await backfillComputerTokenHashes(orm, box)
    expect(report.filled).toBe(1)
    expect(Buffer.from((await stored(orm, 1)).tokenHash!)).toEqual(computerTokenHash(plaintext))
  })
})
