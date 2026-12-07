import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { giteaSyncOutbox, repos, teams, users } from '../../src/db/schema.js'
import { isGiteaConfigured } from '../../src/gitea-config.js'
import {
  claimNextGiteaSync,
  enqueueGiteaSync,
  enqueueTeamRepoRows,
  failGiteaSync,
  giteaSyncBackoffMs,
  settleGiteaSync,
} from '../../src/gitea-sync-outbox.js'
import { GiteaSyncWorker } from '../../src/gitea-sync-worker.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

let target: OpenTestDatabase

beforeEach(async () => {
  target = await openTestDatabase('gitea_sync_outbox')
})

afterEach(async () => {
  await target.cleanup()
})

describe('gitea sync outbox', () => {
  it('upserts one row per target and revision is the CAS token', async () => {
    const revision = await enqueueGiteaSync(target.database.orm, 'user', 7)
    expect(revision).toBe(1)
    const second = await enqueueGiteaSync(target.database.orm, 'user', 7, {
      lastError: '先失败',
    })
    expect(second).toBe(2)
    const [row] = await target.database.orm
      .select()
      .from(giteaSyncOutbox)
      .where(eq(giteaSyncOutbox.targetId, 7))
    expect(row?.revision).toBe(2)
    expect(row?.lastError).toBe('先失败')
    expect(row?.attempts).toBe(0)

    expect(await settleGiteaSync(target.database.orm, 'user', 7, 1)).toBe(false)
    expect(await settleGiteaSync(target.database.orm, 'user', 7, 2)).toBe(true)
    expect(await claimNextGiteaSync(target.database.orm)).toBeNull()
  })

  it('fail writes attempts/backoff and does not overwrite a newer revision', async () => {
    await enqueueGiteaSync(target.database.orm, 'computer', 3)
    const row = await claimNextGiteaSync(target.database.orm)
    expect(row).not.toBeNull()
    const availableAt = Date.now() + giteaSyncBackoffMs(Number(row?.attempts))
    expect(
      await failGiteaSync(target.database.orm, 'computer', 3, 99, 0, 'boom', availableAt),
    ).toBe(false)
    expect(await failGiteaSync(target.database.orm, 'computer', 3, 1, 0, 'boom', availableAt)).toBe(
      true,
    )
    const [failed] = await target.database.orm.select().from(giteaSyncOutbox)
    expect(failed?.attempts).toBe(1)
    expect(failed?.lastError).toBe('boom')
    expect(await claimNextGiteaSync(target.database.orm)).toBeNull()
  })

  it('caps backoff at 300s', () => {
    expect(giteaSyncBackoffMs(0)).toBe(5_000)
    expect(giteaSyncBackoffMs(5)).toBe(160_000)
    expect(giteaSyncBackoffMs(6)).toBe(300_000)
    expect(giteaSyncBackoffMs(20)).toBe(300_000)
  })

  it('owner change registers usable repos and skips missing or deleted ones', async () => {
    const now = Date.now()
    const [user] = await target.database.orm
      .insert(users)
      .values({
        account: 'outbox@example.com',
        displayName: 'Outbox',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: users.id })
    const [team] = await target.database.orm
      .insert(teams)
      .values({
        ownerUserId: Number(user?.id),
        name: '同步团队',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: teams.id })
    const teamId = Number(team?.id)
    const [usable] = await target.database.orm
      .insert(repos)
      .values({
        teamId,
        name: '可用库',
        repoType: 'builtin_gitea',
        gitUrl: 'http://gitea/acme/usable.git',
        branch: 'main',
        giteaRepoId: 10,
        giteaRepoName: 'usable',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: repos.id })
    await target.database.orm.insert(repos).values([
      {
        teamId,
        name: '缺仓库',
        repoType: 'builtin_gitea',
        giteaRepoId: 11,
        giteaRepoName: 'missing',
        createdAt: now,
        updatedAt: now,
      },
      {
        teamId,
        name: '已删库',
        repoType: 'builtin_gitea',
        gitUrl: 'http://gitea/acme/deleted.git',
        branch: 'main',
        giteaRepoId: 12,
        giteaRepoName: 'deleted',
        deletedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ])

    expect(await enqueueTeamRepoRows(target.database.orm, teamId)).toEqual([Number(usable?.id)])
  })

  it('treats a missing token or an invalid URL as not configured', () => {
    const base = {
      orgName: 'beecodeai',
      giteaUrl: 'http://gitea.test:3000',
      serviceToken: 'token',
      missing: [] as string[],
    }
    expect(isGiteaConfigured(base)).toBe(true)
    expect(isGiteaConfigured({ ...base, missing: ['服务令牌'] })).toBe(false)
    expect(isGiteaConfigured({ ...base, giteaUrl: 'ftp://gitea.test' })).toBe(false)
    expect(isGiteaConfigured({ ...base, giteaUrl: '' })).toBe(false)
  })

  it('does not process outbox rows while Gitea is not configured', async () => {
    const now = Date.now()
    const [user] = await target.database.orm
      .insert(users)
      .values({
        account: 'idle@example.com',
        displayName: 'Idle',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: users.id })
    await enqueueGiteaSync(target.database.orm, 'user', Number(user?.id))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const worker = new GiteaSyncWorker(target.database.orm, {
      encrypt: (value: string) => value,
      decrypt: (value: string) => value,
    } as never)
    worker.start()
    await new Promise((resolve) => setTimeout(resolve, 150))
    await worker.stop()

    const [row] = await target.database.orm
      .select()
      .from(giteaSyncOutbox)
      .where(eq(giteaSyncOutbox.targetKind, 'user'))
    expect(row?.attempts).toBe(0)
    expect(row?.lastError).toBeNull()
    expect(warn).not.toHaveBeenCalledWith('[gitea] 收敛失败', expect.anything())
  })

  it('worker records a failure instead of throwing out of the loop', async () => {
    const now = Date.now()
    const [user] = await target.database.orm
      .insert(users)
      .values({
        account: 'worker@example.com',
        displayName: 'Worker',
        status: 'active',
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: users.id })
    await enqueueGiteaSync(target.database.orm, 'user', Number(user?.id))
    const worker = new GiteaSyncWorker(target.database.orm, {
      encrypt: (value: string) => value,
      decrypt: (value: string) => value,
    } as never)
    expect(await worker.runOnce()).toBe(true)
    const [row] = await target.database.orm
      .select()
      .from(giteaSyncOutbox)
      .where(eq(giteaSyncOutbox.targetKind, 'user'))
    expect(row?.attempts).toBe(1)
    expect(row?.lastError).toBeTruthy()
    expect(await worker.runOnce()).toBe(false)
  })
})
