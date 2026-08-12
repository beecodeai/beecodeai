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
    allow_init_script: false,
    init_sh: null,
    workdir_cache_json: null,
    credential_ids: [],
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

  it('filters out test repos', async () => {
    vi.mocked(listRepos).mockReturnValue([
      makeRepo({ id: 'r1', repo_type: 'git' }),
      makeRepo({ id: '__system_test__', repo_type: 'test' }),
      makeRepo({ id: 'r2', repo_type: 'local_path', local_path: '/tmp' }),
    ])
    const result = await handleRepoList(makeCtx(), {})
    expect(result).toHaveLength(2)
    expect(result.map((r) => r.id)).toEqual(['r1', 'r2'])
  })

  it('returns setup sources without exposing setup bodies', async () => {
    vi.mocked(listRepos).mockReturnValue([
      makeRepo({ id: 'db', init_sh: 'echo init', workdir_cache_json: '{"version":1}' }),
      makeRepo({ id: 'repo-file' }),
    ])

    const result = await handleRepoList(makeCtx(), {})

    expect(result).toEqual([
      expect.objectContaining({
        id: 'db',
        init_source: 'database',
        workdir_cache_source: 'database',
      }),
      expect.objectContaining({
        id: 'repo-file',
        init_source: 'repo_file',
        workdir_cache_source: 'repo_file',
      }),
    ])
    expect(result[0]).not.toHaveProperty('init_sh')
    expect(result[0]).not.toHaveProperty('workdir_cache_json')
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

  it('accepts setup file bodies and returns them from detail', async () => {
    vi.mocked(createRepo).mockReturnValue(
      makeRepo({
        id: 'r1',
        init_sh: 'echo init',
        workdir_cache_json: '{"version":1,"entries":[]}',
      }),
    )

    const result = await handleRepoCreate(makeCtx(), {
      id: 'r1',
      init_sh: 'echo init',
      workdir_cache_json: '{"version":1,"entries":[]}',
    })

    expect(result).toMatchObject({
      init_sh: 'echo init',
      workdir_cache_json: '{"version":1,"entries":[]}',
    })
  })

  it('rejects invalid workdir cache JSON at the API boundary', async () => {
    await expect(
      handleRepoCreate(makeCtx(), { id: 'r1', workdir_cache_json: '{invalid' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(createRepo).not.toHaveBeenCalled()
  })

  it('rejects an empty DB init_sh override', async () => {
    await expect(handleRepoCreate(makeCtx(), { id: 'r1', init_sh: '  ' })).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    expect(createRepo).not.toHaveBeenCalled()
  })

  it('rejects ext:: git_url (RCE prevention)', async () => {
    await expect(
      handleRepoCreate(makeCtx(), { id: 'r1', git_url: 'ext::sh -c "whoami"' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('rejects -开头的 git_url (option injection prevention)', async () => {
    await expect(
      handleRepoCreate(makeCtx(), { id: 'r1', git_url: '--upload-pack=malicious' }),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('accepts valid https git_url', async () => {
    vi.mocked(createRepo).mockReturnValue(
      makeRepo({ id: 'r1', git_url: 'https://github.com/user/repo.git' }),
    )
    const r = (await handleRepoCreate(makeCtx(), {
      id: 'r1',
      git_url: 'https://github.com/user/repo.git',
    })) as RepoRow
    expect(r.git_url).toBe('https://github.com/user/repo.git')
  })

  it('accepts valid local path git_url', async () => {
    vi.mocked(createRepo).mockReturnValue(makeRepo({ id: 'r1', git_url: '/path/to/repo.git' }))
    const r = (await handleRepoCreate(makeCtx(), {
      id: 'r1',
      git_url: '/path/to/repo.git',
    })) as RepoRow
    expect(r.git_url).toBe('/path/to/repo.git')
  })
})

describe('handleRepoCreate with local_path', () => {
  it('rejects local_path type without local_path field', async () => {
    await expect(
      handleRepoCreate(makeCtx(), { id: 'r1', repo_type: 'local_path' }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('rejects local_path with relative path', async () => {
    await expect(
      handleRepoCreate(makeCtx(), {
        id: 'r1',
        repo_type: 'local_path',
        local_path: './relative/path',
      }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('accepts local_path with absolute path', async () => {
    vi.mocked(createRepo).mockReturnValue(
      makeRepo({ id: 'r1', repo_type: 'local_path', local_path: '/home/user/project' }),
    )
    const r = (await handleRepoCreate(makeCtx(), {
      id: 'r1',
      repo_type: 'local_path',
      local_path: '/home/user/project',
    })) as RepoRow
    expect(r.repo_type).toBe('local_path')
    expect(r.local_path).toBe('/home/user/project')
  })

  it('accepts local_path with ~ prefixed path', async () => {
    vi.mocked(createRepo).mockReturnValue(
      makeRepo({ id: 'r1', repo_type: 'local_path', local_path: '~/my-project' }),
    )
    const r = (await handleRepoCreate(makeCtx(), {
      id: 'r1',
      repo_type: 'local_path',
      local_path: '~/my-project',
    })) as RepoRow
    expect(r.repo_type).toBe('local_path')
    expect(r.local_path).toBe('~/my-project')
  })

  it('rejects invalid repo_type', async () => {
    await expect(
      handleRepoCreate(makeCtx(), {
        id: 'r1',
        repo_type: 'svn',
      }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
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

  it('rejects update to local_path without local_path on existing git repo', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1', repo_type: 'git' }))
    await expect(
      handleRepoUpdate(makeCtx(), { id: 'r1', repo_type: 'local_path' }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('accepts update with valid local_path when switching to local_path', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1', repo_type: 'git' }))
    vi.mocked(updateRepo).mockReturnValue(
      makeRepo({ id: 'r1', repo_type: 'local_path', local_path: '/home/user/project' }),
    )
    const r = (await handleRepoUpdate(makeCtx(), {
      id: 'r1',
      repo_type: 'local_path',
      local_path: '/home/user/project',
    })) as RepoRow
    expect(r.repo_type).toBe('local_path')
    expect(r.local_path).toBe('/home/user/project')
  })

  it('accepts updating local_path path on existing local_path repo', async () => {
    vi.mocked(getRepo).mockReturnValue(
      makeRepo({ id: 'r1', repo_type: 'local_path', local_path: '/old/path' }),
    )
    vi.mocked(updateRepo).mockReturnValue(
      makeRepo({ id: 'r1', repo_type: 'local_path', local_path: '/new/path' }),
    )
    const r = (await handleRepoUpdate(makeCtx(), {
      id: 'r1',
      local_path: '/new/path',
    })) as RepoRow
    expect(r.local_path).toBe('/new/path')
  })

  it('rejects setting local_path on git repo without changing type', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1', repo_type: 'git' }))
    await expect(
      handleRepoUpdate(makeCtx(), {
        id: 'r1',
        local_path: '/some/path',
      }),
    ).rejects.toMatchObject({
      code: 'InvalidParams',
    })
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

describe('handleRepoCreate/Update with credential_ids', () => {
  it('create 透传 credential_ids 到 createRepo', async () => {
    vi.mocked(createRepo).mockReturnValue(makeRepo({ id: 'r1', credential_ids: ['ds1'] }))
    await handleRepoCreate(makeCtx(), { id: 'r1', credential_ids: ['ds1'] })
    expect(vi.mocked(createRepo)).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ credential_ids: ['ds1'] }),
    )
  })

  it('update 透传 credential_ids 到 updateRepo', async () => {
    vi.mocked(getRepo).mockReturnValue(makeRepo({ id: 'r1' }))
    vi.mocked(updateRepo).mockReturnValue(makeRepo({ id: 'r1', credential_ids: ['ds2'] }))
    await handleRepoUpdate(makeCtx(), { id: 'r1', credential_ids: ['ds2'] })
    expect(vi.mocked(updateRepo)).toHaveBeenCalledWith(
      expect.anything(),
      'r1',
      expect.objectContaining({ credential_ids: ['ds2'] }),
    )
  })
})
