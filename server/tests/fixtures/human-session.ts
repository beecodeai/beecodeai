import { createHash, randomBytes } from 'node:crypto'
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
      email: `${label}-${randomBytes(6).toString('hex')}@example.test`,
      displayName: 'Test Human',
      status: 'active',
      isSuperAdmin: options.isSuperAdmin ?? false,
      passwordHash: 'test-only',
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: users.id })
  if (!user) throw new Error('Test Human insert returned no row')
  // 每个测试用户一个个人团队：repo/create 省略 teamId 时可落到自己的团队，保持旧用例可用。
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