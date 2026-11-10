import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AccessChanges } from '../../src/access-changes.js'
import { CommittedChangePublisher } from '../../src/committed-changes.js'
import { openDatabase, type ServerDatabase } from '../../src/db/database.js'
import { computers, repos, users } from '../../src/db/schema.js'
import { GlobalEventPublisher } from '../../src/global-events.js'
import { HumanAuthService } from '../../src/human-auth.js'
import { HumanSessionRevocations } from '../../src/human-session-revocations.js'
import { registerRepoRoutes } from '../../src/repo-routes.js'
import type { HandlerCtx, RpcHandler } from '../../src/rpc.js'
import { TaskEventPublisher } from '../../src/task-event-publisher.js'
import {
  createTestDatabase,
  seedTestTeamDefaults,
  type TestDatabase,
} from '../fixtures/postgres.js'

const handlers = new Map<string, RpcHandler>()
registerRepoRoutes((method, handler) => handlers.set(method, handler))

const committedChanges = new CommittedChangePublisher(
  new GlobalEventPublisher(),
  new TaskEventPublisher(),
)
const coordinator = { enqueueTask: async () => undefined, enqueueSession: async () => undefined }
const humanSessionRevocations = new HumanSessionRevocations()
const accessChanges = new AccessChanges()

let target: TestDatabase
let database: ServerDatabase
let userA = 0
let computerId = 0
let nameSeq = 0

function testDeps(): HandlerCtx['deps'] {
  return {
    db: database,
    committedChanges,
    coordinator,
    humanSessionRevocations,
    accessChanges,
    humanAuth: new HumanAuthService(database.orm, {
      publicUrl: 'http://test',
      sessionRevocations: humanSessionRevocations,
    }),
    globalEvents: new GlobalEventPublisher(),
  } as unknown as HandlerCtx['deps']
}

async function rpc(
  method: string,
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const handler = handlers.get(method)
  if (!handler) throw new Error(`Missing handler: ${method}`)
  const ctx: HandlerCtx = {
    deps: testDeps(),
    requestId: 'repo-input-normalization-test',
    humanPrincipal: { audience: 'human', userId: userA, authSessionId: 1 },
  }
  return handler(ctx, params) as Promise<Record<string, unknown>>
}

async function errorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; message?: string }> {
  try {
    await promise
    return {}
  } catch (error) {
    return error as { code?: string; message?: string }
  }
}

function nextName(prefix: string): string {
  nameSeq += 1
  return `${prefix}-${nameSeq}`
}

async function createGit(extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return rpc('repo/create', {
    teamId: 1,
    name: nextName('git'),
    repoType: 'git',
    gitUrl: 'git@example/repo.git',
    ...extra,
  })
}

async function createLocalPath(localPath: string): Promise<Record<string, unknown>> {
  return rpc('repo/create', {
    teamId: 1,
    name: nextName('local'),
    repoType: 'local_path',
    computerId,
    localPath,
  })
}

async function readRepo(id: number) {
  const [row] = await database.orm
    .select({ gitUrl: repos.gitUrl, branch: repos.branch, localPath: repos.localPath })
    .from(repos)
    .where(eq(repos.id, id))
  if (!row) throw new Error('repo not found')
  return row
}

const invalidBranches = [
  'a b',
  'a~b',
  'a^b',
  'a:b',
  'a?b',
  'a*b',
  'a[b',
  'a\\b',
  'a..b',
  '.foo',
  'foo.',
  'foo.lock',
  'foo/bar.lock',
  'foo@{1}',
  'a//b',
  '/a',
  'a/',
  'a/.b',
  '-x',
  'HEAD',
]

const validBranches = [
  'main',
  'feature/x',
  'release-1.2',
  'a.b',
  'foo/-bar',
  'refs/heads/foo',
  'head',
  'HEADx',
  '@',
]

beforeAll(async () => {
  target = await createTestDatabase('beecodeai_t43918_repo_input')
  database = await openDatabase(target.appUrl)
  await seedTestTeamDefaults(database)
  const [user] = await database.orm
    .insert(users)
    .values({
      account: 'repo-input@example.test',
      displayName: 'Repo Input',
      status: 'active',
      passwordHash: 'hash',
      createdAt: 1,
      updatedAt: 1,
    })
    .returning({ id: users.id })
  userA = user?.id ?? 0
  const [computer] = await database.orm
    .insert(computers)
    .values({ ownerUserId: userA, name: 'C', createdAt: 1, updatedAt: 1 })
    .returning({ id: computers.id })
  computerId = computer?.id ?? 0
})

afterAll(async () => {
  await database.close()
  await target.drop()
})

describe('repo create/update 输入归一与分支名校验', () => {
  it('create git：gitUrl / branch 首尾空白归一', async () => {
    const created = await createGit({
      gitUrl: '  https://example.com/a.git  ',
      branch: '  develop  ',
    })
    const id = Number(created.id)
    expect(created.gitUrl).toBe('https://example.com/a.git')
    expect(created.branch).toBe('develop')
    const row = await readRepo(id)
    expect(row.gitUrl).toBe('https://example.com/a.git')
    expect(row.branch).toBe('develop')
  })

  it('create git：空 / 纯空白 branch 回落 main', async () => {
    const blank = await createGit({ branch: '   ' })
    expect(blank.branch).toBe('main')
    expect((await readRepo(Number(blank.id))).branch).toBe('main')
    const empty = await createGit({ branch: '' })
    expect(empty.branch).toBe('main')
    const nil = await createGit({ branch: null })
    expect(nil.branch).toBe('main')
    const omitted = await createGit()
    expect(omitted.branch).toBe('main')
  })

  it('create git：纯空白 gitUrl 归 null 后按“必填”拒绝', async () => {
    expect(await errorCode(createGit({ gitUrl: '' }))).toBe('InvalidParams')
    expect(await errorCode(createGit({ gitUrl: '   ' }))).toBe('InvalidParams')
    expect(await errorCode(createGit({ gitUrl: null }))).toBe('InvalidParams')
  })

  it('create git：纯空白 localPath 视为未填，入库 null', async () => {
    const created = await createGit({ localPath: '   ' })
    expect(created.localPath).toBeNull()
    expect((await readRepo(Number(created.id))).localPath).toBeNull()
  })

  it('create local_path：localPath 首尾空白归一', async () => {
    const created = await createLocalPath('  /tmp/x  ')
    expect(created.localPath).toBe('/tmp/x')
    expect((await readRepo(Number(created.id))).localPath).toBe('/tmp/x')
  })

  it('create local_path：纯空白 localPath 拒绝', async () => {
    expect(await errorCode(createLocalPath('   '))).toBe('InvalidParams')
  })

  it('update git：gitUrl / branch 首尾空白归一', async () => {
    const repo = await createGit({ gitUrl: 'git@example/base.git', branch: 'develop' })
    const id = Number(repo.id)
    const updated = await rpc('repo/update', {
      id,
      gitUrl: '  https://example.com/u.git  ',
      branch: '  feature/x  ',
    })
    expect(updated.gitUrl).toBe('https://example.com/u.git')
    expect(updated.branch).toBe('feature/x')
    const row = await readRepo(id)
    expect(row.gitUrl).toBe('https://example.com/u.git')
    expect(row.branch).toBe('feature/x')
  })

  it('update git：空 / 纯空白 branch 落 main', async () => {
    const repo = await createGit({ branch: 'develop' })
    const id = Number(repo.id)
    const blank = await rpc('repo/update', { id, branch: '   ' })
    expect(blank.branch).toBe('main')
    expect((await readRepo(id)).branch).toBe('main')
    await rpc('repo/update', { id, branch: 'develop' })
    const nil = await rpc('repo/update', { id, branch: null })
    expect(nil.branch).toBe('main')
    expect((await readRepo(id)).branch).toBe('main')
  })

  it('update：未提供的字段保持原值（undefined 语义）', async () => {
    const repo = await createGit({ gitUrl: 'git@example/keep.git', branch: 'develop' })
    const id = Number(repo.id)
    const updated = await rpc('repo/update', { id, description: 'kept' })
    expect(updated.gitUrl).toBe('git@example/keep.git')
    expect(updated.branch).toBe('develop')
    const row = await readRepo(id)
    expect(row.gitUrl).toBe('git@example/keep.git')
    expect(row.branch).toBe('develop')
  })

  it('update local_path：localPath 首尾空白归一', async () => {
    const repo = await createLocalPath('/base')
    const id = Number(repo.id)
    const updated = await rpc('repo/update', { id, localPath: '  /after  ' })
    expect(updated.localPath).toBe('/after')
    expect((await readRepo(id)).localPath).toBe('/after')
  })

  it('update local_path：纯空白 localPath 拒绝且不改库', async () => {
    const repo = await createLocalPath('/base')
    const id = Number(repo.id)
    expect(await errorCode(rpc('repo/update', { id, localPath: '   ' }))).toBe('InvalidParams')
    expect((await readRepo(id)).localPath).toBe('/base')
  })

  it('create：非法分支名统一 InvalidParams + 带非法值文案，且不建库', async () => {
    for (const branch of invalidBranches) {
      const before = await rpc('repo/list')
      const count = (before.items as unknown[]).length
      const error = await errorOf(createGit({ branch }))
      expect(error.code).toBe('InvalidParams')
      expect(error.message).toContain(branch)
      const after = await rpc('repo/list')
      expect((after.items as unknown[]).length).toBe(count)
    }
  })

  it('update：非法分支名统一 InvalidParams + 带非法值文案，且不改库', async () => {
    const repo = await createGit({ branch: 'develop' })
    const id = Number(repo.id)
    for (const branch of invalidBranches) {
      const error = await errorOf(rpc('repo/update', { id, branch }))
      expect(error.code).toBe('InvalidParams')
      expect(error.message).toContain(branch)
      expect((await readRepo(id)).branch).toBe('develop')
    }
  })

  it('create / update：合法分支名通过', async () => {
    for (const branch of validBranches) {
      const repo = await createGit({ branch })
      const id = Number(repo.id)
      expect(repo.branch).toBe(branch)
      const updated = await rpc('repo/update', { id, branch })
      expect(updated.branch).toBe(branch)
    }
  })
})
