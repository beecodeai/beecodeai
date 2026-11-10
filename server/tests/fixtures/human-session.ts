import { createHash, randomBytes } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { ServerDatabase } from '../../src/db/database.js'
import { authSessions, teams, users } from '../../src/db/schema.js'

export async function seedHumanSession(
  db: ServerDatabase,
  label: string,
  options: { isSuperAdmin?: boolean } = {},
): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  const now = Date.now()
  const [user] = await db.orm
    .insert(users)
    .values({
      account: `${label}-${randomBytes(6).toString('hex')}@example.test`,
      displayName: 'Test Human',
      status: 'active',
      isSuperAdmin: options.isSuperAdmin ?? false,
      passwordHash: 'test-only',
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: users.id })
  if (!user) throw new Error('Test Human insert returned no row')
  // 默认 team 1 是 fixture 占位 owner=1；若 id=1 没有真实用户，把 team 1 交给首个
  // seedHumanSession 用户，保证显式 teamId: 1 的旧用例仍由当前 actor 治理。
  const [ownerOne] = await db.orm
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, 1))
    .limit(1)
  if (!ownerOne) {
    await db.orm
      .update(teams)
      .set({ ownerUserId: Number(user.id) })
      .where(and(eq(teams.id, 1), eq(teams.ownerUserId, 1)))
  }
  // 每个测试用户一个个人团队：测试显式传 teamId 时可用自己的团队，避免依赖仓库默认团队。
  await db.orm
    .insert(teams)
    .values({
      ownerUserId: Number(user.id),
      name: `personal-${user.id}`,
      description: 'fixture personal team',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
  await db.orm.insert(authSessions).values({
    userId: user.id,
    tokenHash: createHash('sha256').update(token, 'utf8').digest(),
    createdAt: now,
  })
  return token
}

export function humanHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` }
}
