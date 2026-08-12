import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetRepo } = vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-referenced-repo-cloner-dir`
  return { mockGetRepo: vi.fn() }
})

vi.mock('../../src/db/repos', () => ({ getRepo: mockGetRepo }))
vi.mock('../../src/resources/disk-capacity', () => ({
  getDiskCapacityService: () => ({ assertCanCreate: vi.fn().mockResolvedValue(undefined) }),
}))
vi.mock('../../src/services/task-subvolume', () => ({
  ensureTaskSubvolume: vi.fn().mockResolvedValue(undefined),
}))

import { ensureReferencedRepo } from '../../src/services/referenced-repo-cloner'
import { getRepoWorkdirCachePath } from '../../src/services/workdir-cache'

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: 'pipe' })
}

describe('ensureReferencedRepo', () => {
  let tempBase: string
  let repoPath: string
  let referencedRepo: Record<string, unknown>
  const repoId = 'referenced-cache-repo'
  const firstTaskId = 'first-task-with-reference'
  const secondTaskId = 'second-task-with-reference'

  beforeEach(async () => {
    vi.clearAllMocks()
    tempBase = join(
      process.cwd(),
      'tmp',
      `referenced-repo-cloner-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    repoPath = join(tempBase, 'source-repo')
    await mkdir(repoPath, { recursive: true })
    git('git init -b main', repoPath)
    git('git config user.email test@test.com', repoPath)
    git('git config user.name test', repoPath)

    mkdirSync(join(repoPath, 'pkg'), { recursive: true })
    writeFileSync(join(repoPath, 'pkg', 'package.json'), '{"name":"pkg"}\n')
    writeFileSync(join(repoPath, 'pkg', 'package-lock.json'), '{"lockfileVersion":3}\n')
    git('git add .', repoPath)
    git('git commit -m init', repoPath)

    referencedRepo = {
      id: repoId,
      repo_type: 'git',
      git_url: repoPath,
      branch: 'main',
      allow_init_script: true,
      workdir_cache_json: JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'pkg-cache',
            cwd: 'pkg',
            command: 'mkdir -p cache-output && cat package-lock.json > cache-output/generated.txt',
            inputs: ['package.json', 'package-lock.json'],
            outputs: ['cache-output'],
          },
        ],
      }),
    }
    mockGetRepo.mockReturnValue(referencedRepo)
  })

  afterEach(async () => {
    await rm(join(process.env.BEECODEAI_DIR ?? '', 'tasks', firstTaskId), {
      recursive: true,
      force: true,
    })
    await rm(join(process.env.BEECODEAI_DIR ?? '', 'tasks', secondTaskId), {
      recursive: true,
      force: true,
    })
    await rm(join(getRepoWorkdirCachePath(repoId)), { recursive: true, force: true })
    await rm(tempBase, { recursive: true, force: true })
  })

  afterAll(async () => {
    await rm(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
  })

  it('hydrates and reuses the Repo workdir cache for referenced git repositories', async () => {
    const result = await ensureReferencedRepo({} as never, firstTaskId, repoId, 'task-repo')

    expect(result?.error).toBeNull()
    expect(result?.path).toBeTruthy()
    expect(
      readFileSync(join(result!.path!, 'pkg', 'cache-output', 'generated.txt'), 'utf8'),
    ).toContain('lockfileVersion')
    expect(existsSync(join(getRepoWorkdirCachePath(repoId), 'pkg-cache', 'manifest.json'))).toBe(
      true,
    )

    const cachedOutput = join(
      getRepoWorkdirCachePath(repoId),
      'pkg-cache',
      'outputs',
      'cache-output',
      'generated.txt',
    )
    writeFileSync(cachedOutput, 'cache-hit-marker\n')

    const secondResult = await ensureReferencedRepo({} as never, secondTaskId, repoId, 'task-repo')

    expect(
      readFileSync(join(secondResult!.path!, 'pkg', 'cache-output', 'generated.txt'), 'utf8'),
    ).toBe('cache-hit-marker\n')
  })

  it('does not build cache outputs for a referenced repository without setup opt-in', async () => {
    mockGetRepo.mockReturnValue({
      ...referencedRepo,
      allow_init_script: false,
    })

    const result = await ensureReferencedRepo({} as never, firstTaskId, repoId, 'task-repo')

    expect(result?.error).toBeNull()
    expect(existsSync(join(result!.path!, 'pkg', 'cache-output'))).toBe(false)
    expect(existsSync(join(getRepoWorkdirCachePath(repoId), 'pkg-cache'))).toBe(false)
  })
})
