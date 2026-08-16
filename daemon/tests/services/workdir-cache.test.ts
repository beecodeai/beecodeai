import { execSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cloneRepoOptimized } from '../../src/services/clone-strategy'
import { CACHE_DIR } from '../../src/services/exec-utils'
import {
  assertWorkdirCacheCopyCapacity,
  copyTree,
  hydrateWorkdirCache,
} from '../../src/services/workdir-cache'
import { parseWorkdirCacheConfig } from '../../src/services/workdir-cache-config'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-workdir-cache-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(async () => {
  await rm(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

function git(cmd: string, cwd: string): void {
  execSync(cmd, { cwd, stdio: 'pipe' })
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

describe('Workdir Cache copy policy', () => {
  it('uses one reflink-auto command and propagates copy errors', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('permission denied'))
    const base = join(process.cwd(), 'tmp', `workdir-copy-${Date.now()}`)

    await expect(copyTree('/source/tree', join(base, 'output'), execute)).rejects.toThrow(
      'permission denied',
    )
    expect(execute).toHaveBeenCalledWith('cp', [
      '--reflink=auto',
      '-a',
      '--',
      '/source/tree',
      join(base, 'output'),
    ])
    await rm(base, { recursive: true, force: true })
  })

  it('rejects a non-CoW copy that would cross the disk block threshold', () => {
    const capacity = {
      status: 'ok' as const,
      path: '/data',
      totalBytes: 10_000,
      availableBytes: 1_000,
      usedBytes: 9_000,
      warningPercent: 80,
      blockPercent: 95,
      usedPercent: 90,
    }

    expect(() => assertWorkdirCacheCopyCapacity(capacity, 600)).toThrow(
      'Workdir Cache requires 600 bytes',
    )
    expect(() => assertWorkdirCacheCopyCapacity(capacity, 500)).not.toThrow()
  })

  it('checks all hydrate outputs before creating a destination', async () => {
    const base = join(process.cwd(), 'tmp', `workdir-capacity-${Date.now()}`)
    const source = join(base, 'workdir-cache', 'entry', 'outputs', 'cache-output')
    await mkdir(source, { recursive: true })
    writeFileSync(join(source, 'file.txt'), 'cached')
    const assertCapacity = vi.fn().mockRejectedValue(new Error('capacity blocked'))

    await expect(
      hydrateWorkdirCache(
        join(base, 'workdir'),
        {
          repoCacheRoot: base,
          entries: [
            {
              id: 'entry',
              cwd: 'pkg',
              command: 'true',
              inputs: [],
              inputCommands: [],
              outputs: ['cache-output'],
            },
          ],
        },
        { assertCapacity },
      ),
    ).rejects.toThrow('capacity blocked')
    expect(assertCapacity).toHaveBeenCalledWith([source])
    expect(existsSync(join(base, 'workdir', 'pkg', 'cache-output'))).toBe(false)
    await rm(base, { recursive: true, force: true })
  })
})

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

  it('supports a Repo Workdir Cache entry rooted at the repository', async () => {
    writeFileSync(join(repoPath, 'root-input.txt'), 'root input\n')
    git('git add root-input.txt', repoPath)
    git('git commit -m "add root cache input"', repoPath)

    const config = JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'root-cache',
          cwd: '.',
          command: 'mkdir -p root-output && cat root-input.txt > root-output/generated.txt',
          inputs: ['root-input.txt'],
          outputs: ['root-output'],
        },
      ],
    })

    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true, config)

    expect(readFileSync(join(workdir1, 'root-output', 'generated.txt'), 'utf8')).toBe(
      'root input\n',
    )
  })

  it('only permits the exact root marker for cwd', () => {
    const entry = {
      id: 'root-cache',
      cwd: '.',
      command: 'mkdir -p output',
      inputs: ['input.txt'],
      outputs: ['output'],
    }

    expect(() =>
      parseWorkdirCacheConfig(JSON.stringify({ version: 1, entries: [entry] })),
    ).not.toThrow()
    expect(() =>
      parseWorkdirCacheConfig(JSON.stringify({ version: 1, entries: [{ ...entry, cwd: './' }] })),
    ).toThrow('entries[0].cwd must not escape cwd')
    expect(() =>
      parseWorkdirCacheConfig(
        JSON.stringify({ version: 1, entries: [{ ...entry, inputs: ['.'] }] }),
      ),
    ).toThrow('entries[0].inputs[0] must not escape cwd')
    expect(() =>
      parseWorkdirCacheConfig(
        JSON.stringify({ version: 1, entries: [{ ...entry, outputs: ['.'] }] }),
      ),
    ).toThrow('entries[0].outputs[0] must not escape cwd')
  })

  it('does not run Workdir Cache commands without allowInitScript opt-in', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', false)

    expect(existsSync(join(workdir1, 'pkg', 'cache-output'))).toBe(false)
    expect(existsSync(join(CACHE_DIR, 'repos', repoId, 'workdir-cache'))).toBe(false)
  })

  it('uses the supplied Repo workdirCacheJson instead of the repository file', async () => {
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'repo-cache',
          cwd: 'pkg',
          command: 'mkdir -p repo-output && echo repo > repo-output/value.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['repo-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "add repository cache fixture"', repoPath)

    const config = JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'db-cache',
          cwd: 'pkg',
          command: 'mkdir -p db-output && echo db > db-output/value.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['db-output'],
        },
      ],
    })

    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true, config)

    expect(readFileSync(join(workdir1, 'pkg', 'db-output', 'value.txt'), 'utf8')).toBe('db\n')
    expect(existsSync(join(workdir1, 'pkg', 'repo-output'))).toBe(false)
  })

  it('uses the repository workdir cache file when the DB override is null', async () => {
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true, null)

    expect(readFileSync(join(workdir1, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'lockfileVersion',
    )
  })

  it('rebuilds the cache when the supplied Repo JSON changes', async () => {
    const config = (value: string) =>
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: 'db-cache',
            cwd: 'pkg',
            command: `mkdir -p db-output && echo ${value} > db-output/value.txt`,
            inputs: ['package.json', 'package-lock.json', '.npmrc'],
            outputs: ['db-output'],
          },
        ],
      })

    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true, config('v1'))
    await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true, config('v2'))

    expect(readFileSync(join(workdir2, 'pkg', 'db-output', 'value.txt'), 'utf8')).toBe('v2\n')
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

    const warning = await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(warning).toContain('Workdir Cache failed')
    expect(warning).toContain('source-only')
    expect(existsSync(join(workdir2, '.git'))).toBe(true)
    expect(existsSync(join(workdir2, 'pkg', 'cache-output'))).toBe(false)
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

  it('falls back to source-only without partial outputs when hydrate fails', async () => {
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'first-cache',
          cwd: 'pkg',
          command: 'mkdir -p first-output && echo first > first-output/value.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['first-output'],
        },
        {
          id: 'second-cache',
          cwd: 'pkg',
          command: 'mkdir -p second-output && echo second > second-output/value.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['second-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "add two cache entries"', repoPath)
    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)
    await rm(
      join(CACHE_DIR, 'repos', repoId, 'workdir-cache', 'second-cache', 'outputs', 'second-output'),
      { recursive: true, force: true },
    )

    const warning = await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(warning).toContain('Workdir Cache failed')
    expect(warning).toContain('source-only')
    expect(existsSync(join(workdir2, '.git'))).toBe(true)
    expect(existsSync(join(workdir2, 'pkg', 'first-output'))).toBe(false)
    expect(existsSync(join(workdir2, 'pkg', 'second-output'))).toBe(false)
  })

  it('rebuilds when inputCommands stdout changes', async () => {
    const versionPath = join(tempBase, 'tool-version.txt')
    writeFileSync(versionPath, 'v1\n')
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'mkdir -p cache-output && cat package-lock.json > cache-output/generated.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          inputCommands: [`cat ${versionPath}`],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "add input command"', repoPath)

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
    writeFileSync(versionPath, 'v2\n')

    await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(readFileSync(join(workdir2, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'lockfileVersion',
    )
    expect(readFileSync(join(workdir2, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).not.toBe(
      'old-cache\n',
    )
  })

  it('fails cache preparation when an inputCommand fails and keeps the published entry', async () => {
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
          command: 'mkdir -p cache-output && cat package-lock.json > cache-output/generated.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          inputCommands: ['echo before-fail && exit 12'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "fail input command"', repoPath)

    const warning = await cloneRepoOptimized(workdir2, repoId, repoPath, 'main', true)

    expect(warning).toContain('Workdir Cache failed')
    expect(warning).toContain('source-only')
    expect(existsSync(join(workdir2, '.git'))).toBe(true)
    expect(existsSync(join(workdir2, 'pkg', 'cache-output'))).toBe(false)
    expect(readFileSync(cachedOutput, 'utf8')).toBe('old-cache\n')
  })

  it('fails cache preparation when an inputCommand produces no meaningful stdout', async () => {
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'mkdir -p cache-output && echo built > cache-output/generated.txt',
          inputs: ['package.json'],
          inputCommands: ['printf "  \\n\\t"'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "add empty input command"', repoPath)

    const warning = await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)

    expect(warning).toContain('inputCommand produced empty stdout')
    expect(warning).toContain('source-only')
    expect(existsSync(join(workdir1, 'pkg', 'cache-output'))).toBe(false)
  })

  it('runs cache commands in the repository cwd login environment', async () => {
    const loginHome = join(tempBase, 'login-home')
    const toolDir = join(repoPath, 'pkg', 'tool-bin')
    mkdirSync(loginHome, { recursive: true })
    mkdirSync(toolDir, { recursive: true })
    writeFileSync(join(loginHome, '.bash_profile'), 'export PATH="$PWD/tool-bin:$PATH"\n')
    writeFileSync(join(toolDir, 'repo-tool'), '#!/bin/bash\nprintf "repo-login-environment\\n"\n', {
      mode: 0o755,
    })
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'mkdir -p cache-output && repo-tool > cache-output/generated.txt',
          inputs: ['package.json'],
          inputCommands: ['repo-tool'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .', repoPath)
    git('git commit -m "add repository login tool"', repoPath)
    const previousHome = process.env.HOME
    process.env.HOME = loginHome

    try {
      const warning = await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)

      expect(warning).toBeUndefined()
      expect(readFileSync(join(workdir1, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toBe(
        'repo-login-environment\n',
      )
    } finally {
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
    }
  })

  it('supports nested output directories declared by the repository', async () => {
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: 'mkdir -p dist/assets && echo nested > dist/assets/generated.txt',
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['dist/assets'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "use nested output"', repoPath)

    await cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true)

    expect(readFileSync(join(workdir1, 'pkg', 'dist', 'assets', 'generated.txt'), 'utf8')).toBe(
      'nested\n',
    )
  })

  it('serializes concurrent clones for the same repo and builds a missing entry once', async () => {
    const counterPath = join(tempBase, 'build-count.txt')
    writeJson(join(repoPath, '.beecodeai', 'workdir-cache.json'), {
      version: 1,
      entries: [
        {
          id: 'pkg-cache',
          cwd: 'pkg',
          command: `mkdir -p cache-output && echo build >> ${counterPath} && cat package-lock.json > cache-output/generated.txt`,
          inputs: ['package.json', 'package-lock.json', '.npmrc'],
          outputs: ['cache-output'],
        },
      ],
    })
    git('git add .beecodeai/workdir-cache.json', repoPath)
    git('git commit -m "count cache builds"', repoPath)
    const workdir3 = join(tempBase, 'workdir-3')

    await Promise.all([
      cloneRepoOptimized(workdir1, repoId, repoPath, 'main', true),
      cloneRepoOptimized(workdir3, repoId, repoPath, 'main', true),
    ])

    expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toEqual(['build'])
    expect(readFileSync(join(workdir1, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
      'lockfileVersion',
    )
    expect(readFileSync(join(workdir3, 'pkg', 'cache-output', 'generated.txt'), 'utf8')).toContain(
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
