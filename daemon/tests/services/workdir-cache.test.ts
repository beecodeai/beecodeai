import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cloneRepoOptimized } from '../../src/services/clone-strategy'
import { CACHE_DIR } from '../../src/services/exec-utils'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-workdir-cache-dir`
})

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: 'pipe' })
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

describe('Workdir Cache integration', () => {
  let tempBase: string
  let repoPath: string
  let repoId: string
  let workdir1: string
  let workdir2: string

  beforeEach(async () => {
    tempBase = join(
      process.cwd(),
      'tmp',
      `workdir-cache-test-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    )
    repoPath = join(tempBase, 'repo')
    repoId = `workdir-cache-${Date.now()}-${Math.random().toString(16).slice(2)}`
    workdir1 = join(tempBase, 'workdir-1')
    workdir2 = join(tempBase, 'workdir-2')

    await mkdir(repoPath, { recursive: true })
    git('git init -b main', repoPath)
    git('git config user.email test@test.com', repoPath)
    git('git config user.name test', repoPath)

    mkdirSync(join(repoPath, '.beecodeai'), { recursive: true })
    mkdirSync(join(repoPath, 'pkg'), { recursive: true })
    writeFileSync(join(repoPath, 'pkg', 'package.json'), '{"name":"pkg"}\n')
    writeFileSync(join(repoPath, 'pkg', 'package-lock.json'), '{"lockfileVersion":3}\n')
    writeFileSync(join(repoPath, 'pkg', '.npmrc'), 'engine-strict=true\n')
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'mkdir -p cache-output && cat package-lock.json > cache-output/generated.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .', repoPath)
    git('git commit -m init', repoPath)
  })

  afterEach(async () => {
    await rm(join(CACHE_DIR, 'repos', repoId), { recursive: true, force: true })
    await rm(tempBase, { recursive: true, force: true })
  })

  it('hydrates declared outputs into cloned workdirs and reuses a matching cache without rerunning command', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)
    expect(readFileSync(join(workdir1, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'lockfileVersion',
    )

    const cachedOutput = join(
      CACHE_DIR,
      'repos',
      repoId,
      'workdir-cache',
      'pkg-cache',
      'outputs',
      'cache-output',
      'generated.txt',
    )
    expect(existsSync(cachedOutput)).toBe(true)
    writeFileSync(cachedOutput, 'cache-hit-marker\n')

    await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(readFileSync(join(workdir2, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toBe(
      'cache-hit-marker\n',
    )
  })

  it('does not run Workdir Cache commands without allow_init_script opt-in', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', false)

    expect(existsSync(join(workdir1, 'pkg', 'cache-output'))).toBe(false)
    expect(existsSync(join(CACHE_DIR, 'repos', repoId, 'workdir-cache'))).toBe(false)
  })

  it('keeps the published cache when a rebuild command fails', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)
    const cachedOutput = join(
      CACHE_DIR,
      'repos',
      repoId,
      'workdir-cache',
      'pkg-cache',
      'outputs',
      'cache-output',
      'generated.txt',
    )
    writeFileSync(cachedOutput, 'old-cache\n')

    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'exit 42',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "break cache command"', repoPath)

    await expect(cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)).rejects.toThrow()
    expect(readFileSync(cachedOutput, 'utf8')).toBe('old-cache\n')
  })

  it('recovers previous published cache and removes deterministic building leftovers', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)
    const entryRoot = join(CACHE_DIR, 'repos', repoId, 'workdir-cache', 'pkg-cache')
    const previousRoot = join(CACHE_DIR, 'repos', repoId, 'workdir-cache', '.previous', 'pkg-cache')
    const buildingRoot = join(CACHE_DIR, 'repos', repoId, 'workdir-cache', '.building', 'pkg-cache')
    await mkdir(join(previousRoot, '..'), { recursive: true })
    await rename(entryRoot, previousRoot)
    await mkdir(buildingRoot, { recursive: true })

    await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(existsSync(entryRoot)).toBe(true)
    expect(existsSync(previousRoot)).toBe(false)
    expect(existsSync(buildingRoot)).toBe(false)
    expect(readFileSync(join(workdir2, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'lockfileVersion',
    )
  })

  it('rebuilds the current cache when a declared input changes', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)

    writeFileSync(
      join(repoPath, 'pkg', 'package-lock.json'),
      '{"lockfileVersion":3,"changed":true}\n',
    )
    git('git add pkg/package-lock.json', repoPath)
    git('git commit -m "change lock"', repoPath)

    await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(readFileSync(join(workdir2, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'changed',
    )
  })
})
