import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { computers, repos, teams, users } from './db/schema.js'

/** 内置管理员：预创建出来、等登录码认领的那个账号。 */
export const BUILT_IN_OWNER_EMAIL = 'admin@beecodeai.local'
export const BUILT_IN_OWNER_DISPLAY_NAME = '管理员'
export const BUILT_IN_OWNER_COMPUTER_NAME = '管理员电脑'
export const BUILT_IN_OWNER_TEAM_NAME = '我的团队'
export const BUILT_IN_OWNER_REPO_NAME = '临时目录'
export const BUILT_IN_OWNER_REPO_DESCRIPTION = '没有代码，先在这里开始'

/** 预创建与认领共用的 advisory lock：并发启动不会建两份，认领与建号互斥。 */
export const OWNER_BOOTSTRAP_LOCK_ID = 43_162_001

export interface ClaimableOwner {
  id: number
  email: string
  displayName: string
}

/**
 * 可认领的超管 = 启用中的超管、且还没有密码。
 * 认领目标与 health 判据用同一张表的互补条件：可认领时必然没有可登录超管。
 */
export async function findClaimableOwner(orm: ServerOrm): Promise<ClaimableOwner | null> {
  const [row] = await orm
    .select({ id: users.id, email: users.email, displayName: users.displayName })
    .from(users)
    .where(
      and(eq(users.isSuperAdmin, true), eq(users.status, 'active'), isNull(users.passwordHash)),
    )
    .orderBy(asc(users.id))
    .limit(1)
  return row ?? null
}

/** 存在可登录的超管（启用 + 有密码）；health.initialized 的唯一判据。 */
export async function hasLoginableSuperAdmin(orm: ServerOrm): Promise<boolean> {
  const [row] = await orm
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.isSuperAdmin, true),
        eq(users.status, 'active'),
        sql`${users.passwordHash} IS NOT NULL`,
      ),
    )
    .limit(1)
  return row !== undefined
}

/**
 * 新装预创建：管理员（无密码）、默认团队、临时目录、管理员电脑。
 * 只在 users 空表时生效；已有人在的数库一律不动（不兼容旧库、不回填）。
 * 单事务 + advisory lock：失败整体回滚，重启可重试。
 */
export async function provisionInitialOwner(
  orm: ServerOrm,
  now: number,
): Promise<{ provisioned: boolean }> {
  return orm.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_BOOTSTRAP_LOCK_ID})`)
    const [existing] = await tx.select({ id: users.id }).from(users).limit(1)
    if (existing) return { provisioned: false }

    const [owner] = await tx
      .insert(users)
      .values({
        email: BUILT_IN_OWNER_EMAIL,
        displayName: BUILT_IN_OWNER_DISPLAY_NAME,
        status: 'active',
        passwordHash: null,
        isSuperAdmin: true,
        isReadOnly: false,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    if (!owner) throw new Error('Owner insert returned no row')

    const [team] = await tx
      .insert(teams)
      .values({
        ownerUserId: owner.id,
        name: BUILT_IN_OWNER_TEAM_NAME,
        description: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    if (!team) throw new Error('Owner team insert returned no row')

    const [repo] = await tx
      .insert(repos)
      .values({
        teamId: team.id,
        name: BUILT_IN_OWNER_REPO_NAME,
        repoType: 'empty',
        branch: 'main',
        description: BUILT_IN_OWNER_REPO_DESCRIPTION,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    if (!repo) throw new Error('Owner repo insert returned no row')

    const [computer] = await tx
      .insert(computers)
      .values({
        ownerUserId: owner.id,
        name: BUILT_IN_OWNER_COMPUTER_NAME,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    if (!computer) throw new Error('Owner computer insert returned no row')

    await recordAudit(tx, {
      action: 'auth/provisionOwner',
      targetType: 'user',
      targetId: owner.id,
      targetName: owner.displayName,
      actor: { type: 'user', userId: owner.id, name: owner.displayName },
      after: {
        userId: owner.id,
        teamId: team.id,
        repoId: repo.id,
        computerId: computer.id,
      },
      sourceIp: null,
    })
    return { provisioned: true }
  })
}
