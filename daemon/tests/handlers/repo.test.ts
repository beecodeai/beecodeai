/**
 * handlers/repo.ts 单元测试 — list/get/create/update/delete
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoRow } from '../../src/db/repos'

vi.mock('../../src/db/repos.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/repos.js')>()
  return {
    ...actual,
    listRepos: vi.fn(),
    getRepo: vi.fn(),
    createRepo: vi.fn(),
    updateRepo: vi.fn(),
    deleteRepo: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({})),
}))

import { createRepo, deleteRepo, getRepo, listRepos, updateRepo } from '../../src/db/repos'
import {
  handleRepoCreate,
  handleRepoDelete,
  handleRepoGet,
  handleRepoList,
  handleRepoUpdate,
} from '../../src/handlers/repo'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {} as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeRepo(overrides: Partial<RepoRow> = {}): RepoRow {
  return {
    id: 'r1',
    repo_type: 'git',
    git_url: null,
    branch: 'main',
    description: null,
    subdirectory: null,
    local_path: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('handleRepoList', () => {
  it('returns repos', async () => {
    vi.mocked(listRepos).mockReturnValue([makeRepo({ id: 'r1' })])
    const r = (await handleRepoList(makeCtx(), {})) as RepoRow[]
    expect(r).toHaveLength(1)
    expect(r[0].id).toBe('r1')
  })

  it('lets raw db errors bubble to dispatcher', async () => {
    vi.mocked(listRepos).mockImplementation(() => {
      throw new Error('db')
    })
    await expect(handleRepoList(makeCtx(), {})).rejects.toThrow('db')
  })
})

describe('handleRepoGet', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleRepoGet(makeCtx(), {})).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('not found → RepoNotFound', async () => {
    vi.mocked(getRepo).mockReturnValue(undefined)
    await expect(handleRepoGet(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'RepoNotFound',
    })
  })

  it('returns repo', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1' }))
    const r = (await handleRepoGet(makeCtx(), { id: 'r1' })) as RepoRow
    expect(r.id).toBe('r1')
  })
})

describe('handleRepoCreate', () => {
  it('zod fail → InvalidParams', async () => {
    await expect(handleRepoCreate(makeCtx(), { id: '../bad' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('duplicate id → RepoExists', async () => {
    vi.mocked(createRepo).mockImplementation(() => {
      throw Object.assign(new Error('dup'), { code: 'SQLITE_CONSTRAINT_PRIMARYKEY' })
    })
    await expect(handleRepoCreate(makeCtx(), { id: 'r1' })).rejects.toMatchObject({
      code: 'RepoExists',
    })
  })

  it('success returns repo', async () => {
    vi.mocked(createRepo).mockReturnValue(makeRepo({ id: 'r1', description: 'Test repo' }))
    const r = (await handleRepoCreate(makeCtx(), { id: 'r1', description: 'Test repo' })) as RepoRow
    expect(r.id).toBe('r1')
    expect(r.description).toBe('Test repo')
  })
})

describe('handleRepoUpdate', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleRepoUpdate(makeCtx(), { branch: 'dev' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('empty body → InvalidParams', async () => {
    await expect(handleRepoUpdate(makeCtx(), { id: 'r1' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('not found → RepoNotFound', async () => {
    vi.mocked(getRepo).mockReturnValue(undefined)
    await expect(handleRepoUpdate(makeCtx(), { id: 'r1', branch: 'dev' })).rejects.toMatchObject({
      code: 'RepoNotFound',
    })
  })

  it('returns updated repo', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1' }))
    vi.mocked(updateRepo).mockReturnValue(makeRepo({ id: 'r1', branch: 'dev' }))
    const r = (await handleRepoUpdate(makeCtx(), { id: 'r1', branch: 'dev' })) as RepoRow
    expect(r.branch).toBe('dev')
  })
})

describe('handleRepoDelete', () => {
  it('missing id → InvalidParams', async () => {
    await expect(handleRepoDelete(makeCtx(), {})).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('not found → RepoNotFound', async () => {
    vi.mocked(deleteRepo).mockReturnValue(false)
    await expect(handleRepoDelete(makeCtx(), { id: 'x' })).rejects.toMatchObject({
      code: 'RepoNotFound',
    })
  })

  it('success returns deleted:true', async () => {
    vi.mocked(deleteRepo).mockReturnValue(true)
    const r = await handleRepoDelete(makeCtx(), { id: 'r1' })
    expect(r).toEqual({ deleted: true })
  })
})
