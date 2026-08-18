import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos } from './db/schema.js'

export const SYSTEM_TEST_REPO_NAME = 'BeeCodeAI 系统测试'

export async function ensureSystemTestRepo(db: ServerOrm): Promise<number> {
  const [existing] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(eq(repos.repoType, 'systemTest'))
    .limit(1)
  if (existing) return existing.id
  const at = Date.now()
  await db
    .insert(repos)
    .values({
      name: SYSTEM_TEST_REPO_NAME,
      repoType: 'systemTest',
      description: 'System self-test',
      credentialIds: [],
      createdAt: at,
      updatedAt: at,
    })
    .onConflictDoNothing()
  const [created] = await db
    .select({ id: repos.id })
    .from(repos)
    .where(eq(repos.repoType, 'systemTest'))
    .limit(1)
  if (!created) throw new Error('System test repo insert returned no row')
  return created.id
}
