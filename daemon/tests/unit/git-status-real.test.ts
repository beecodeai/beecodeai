import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getGitStatus } from '../../src/handlers/git-status.js'

const tempDirs: string[] = []

function createRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'git-status-real-'))
  tempDirs.push(root)
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root })
  writeFileSync(join(root, 'tracked.txt'), 'initial\n')
  execFileSync('git', ['add', 'tracked.txt'], { cwd: root })
  execFileSync('git', ['commit', '--quiet', '-m', 'initial'], { cwd: root })
  return root
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('getGitStatus managed marker directory', () => {
  it('reads real Git status from a two-level subdirectory using the managed clone root marker', async () => {
    const root = createRepository()
    const nested = join(root, 'packages', 'app')
    mkdirSync(nested, { recursive: true })
    writeFileSync(join(root, 'tracked.txt'), 'dirty\n')

    await expect(getGitStatus(nested, root)).resolves.toMatchObject({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: false,
      changes: [{ code: '.M', path: 'tracked.txt' }],
    })
  })

  it('reads a clean managed clone root directly', async () => {
    const root = createRepository()

    await expect(getGitStatus(root, root)).resolves.toMatchObject({
      status: 'git',
      branch: { kind: 'branch', name: 'main' },
      isClean: true,
      changes: [],
    })
  })

  it('supports a linked worktree whose marker is a .git file', async () => {
    const root = createRepository()
    const worktree = join(root, '..', 'linked-worktree')
    tempDirs.push(worktree)
    execFileSync('git', ['worktree', 'add', '--quiet', '-b', 'linked', worktree], { cwd: root })

    await expect(getGitStatus(worktree, worktree)).resolves.toMatchObject({
      status: 'git',
      branch: { kind: 'branch', name: 'linked' },
      isClean: true,
    })
  })

  it('does not infer a Git repository from an external local path parent', async () => {
    const root = createRepository()
    const externalLocalPath = join(root, 'not-a-repository', 'nested')
    mkdirSync(externalLocalPath, { recursive: true })

    await expect(getGitStatus(externalLocalPath, externalLocalPath)).resolves.toEqual({
      status: 'not_git',
    })
  })

  it('does not infer a Git repository from outside the managed clone root', async () => {
    const outerRepository = createRepository()
    const managedRoot = join(outerRepository, 'workdirs', 'agent')
    const subdirectory = join(managedRoot, 'packages', 'app')
    mkdirSync(subdirectory, { recursive: true })

    await expect(getGitStatus(subdirectory, managedRoot)).resolves.toEqual({ status: 'not_git' })
  })
})
