import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  assertGitDependencyReady,
  GitDependency,
  type GitDependencyDependencies,
  type SystemDependencyInfo,
} from '../../src/services/git-dependency'

const INDEX_URL = 'https://registry.npmmirror.com/-/binary/git-for-windows/'
const VERSION = 'v2.56.0.windows.4'
const roots: string[] = []

function makeHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-git-dependency-'))
  roots.push(root)
  return root
}

function createDependencies(
  home: string,
  overrides: Partial<GitDependencyDependencies> = {},
): GitDependencyDependencies {
  return {
    platform: 'win32',
    arch: 'x64',
    homeDir: home,
    now: () => 1_000,
    getEnvironment: async () => ({ PATH: 'C:\\Windows\\System32' }),
    probeBash: vi.fn(async () => '2.56.0.windows.4'),
    probeGit: vi.fn(async () => '2.56.0.windows.4'),
    fetchText: vi.fn(async (url: string) => {
      if (url === INDEX_URL) return JSON.stringify([{ name: `${VERSION}/` }])
      return JSON.stringify([{ name: 'PortableGit-2.56.0.4-64-bit.7z.exe' }])
    }),
    download: vi.fn(async () => undefined),
    verifyAuthenticode: vi.fn(async () => true),
    extract: vi.fn(async (_file: string, target: string) => {
      mkdirSync(join(target, 'bin'), { recursive: true })
      mkdirSync(join(target, 'cmd'), { recursive: true })
      writeFileSync(join(target, 'bin', 'bash.exe'), '')
      writeFileSync(join(target, 'cmd', 'git.exe'), '')
    }),
    hasActiveWorkers: vi.fn(() => false),
    clearEnvironment: vi.fn(),
    onInstalled: vi.fn(),
    ...overrides,
  }
}

function makeReady(home: string): void {
  mkdirSync(join(home, '.local', 'git', 'bin'), { recursive: true })
  writeFileSync(join(home, '.local', 'git', 'bin', 'bash.exe'), '')
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function gateDependency(status: SystemDependencyInfo['status']) {
  return {
    getInfo: async (): Promise<SystemDependencyInfo> => ({
      id: 'git-for-windows',
      status,
      installable: true,
    }),
  }
}

describe('GitDependency', () => {
  it('missing when no bash candidate exists', async () => {
    const dependencies = createDependencies(makeHome())
    const dependency = new GitDependency(dependencies)

    await expect(dependency.getInfo()).resolves.toEqual({
      id: 'git-for-windows',
      status: 'missing',
      installable: true,
    })
    expect(dependencies.fetchText).not.toHaveBeenCalled()
  })

  it('ready when both bash and login-env git probes pass, with update info', async () => {
    const home = makeHome()
    makeReady(home)
    const dependencies = createDependencies(home, {
      fetchText: vi.fn(async () => JSON.stringify([{ name: 'v2.56.0.windows.9/' }])),
    })
    const dependency = new GitDependency(dependencies)

    await expect(dependency.getInfo({ checkLatest: true })).resolves.toEqual({
      id: 'git-for-windows',
      status: 'ready',
      installable: true,
      version: '2.56.0.windows.4',
      latestVersion: '2.56.0.windows.9',
      updateAvailable: true,
    })
  })

  it('does not install on Windows ARM64', async () => {
    const dependency = new GitDependency(createDependencies(makeHome(), { arch: 'arm64' }))
    await expect(dependency.getInfo()).resolves.toMatchObject({
      status: 'missing',
      installable: false,
    })
    await expect(dependency.install()).rejects.toMatchObject({ code: 'DependencyUnsupported' })
  })

  it('allows first install while a worker is active', async () => {
    const home = makeHome()
    const dependencies = createDependencies(home, { hasActiveWorkers: vi.fn(() => true) })
    const dependency = new GitDependency(dependencies)

    await expect(dependency.install()).resolves.toEqual({ installing: true })
    await vi.waitFor(() => expect(dependencies.extract).toHaveBeenCalled())
    await vi.waitFor(() =>
      expect(existsSync(join(home, '.local', 'git', 'bin', 'bash.exe'))).toBe(true),
    )
    expect(dependencies.download).toHaveBeenCalledWith(
      `${INDEX_URL}${VERSION}/PortableGit-2.56.0.4-64-bit.7z.exe`,
      expect.stringContaining('PortableGit.exe'),
      10 * 60 * 1000,
    )
    expect(dependencies.clearEnvironment).toHaveBeenCalled()
    expect(dependencies.onInstalled).toHaveBeenCalled()
  })

  it('does not reuse a cached latest-version failure during install', async () => {
    const home = makeHome()
    makeReady(home)
    let first = true
    const dependencies = createDependencies(home, {
      fetchText: vi.fn(async (url: string) => {
        if (first) {
          first = false
          throw new Error('temporary network failure')
        }
        if (url === INDEX_URL) return JSON.stringify([{ name: `${VERSION}/` }])
        return JSON.stringify([{ name: 'PortableGit-2.56.0.4-64-bit.7z.exe' }])
      }),
    })
    const dependency = new GitDependency(dependencies)

    await dependency.getInfo({ checkLatest: true })
    await expect(dependency.install()).resolves.toEqual({ installing: true })
    await vi.waitFor(() => expect(dependencies.onInstalled).toHaveBeenCalled())
  })

  it('replaces an existing managed Git when no worker is active', async () => {
    const home = makeHome()
    makeReady(home)
    const dependencies = createDependencies(home)
    const dependency = new GitDependency(dependencies)

    await expect(dependency.install()).resolves.toEqual({ installing: true })
    await vi.waitFor(() => expect(dependencies.onInstalled).toHaveBeenCalled())
    expect(existsSync(join(home, '.local', 'git', 'bin', 'bash.exe'))).toBe(true)
    expect(existsSync(join(home, '.local', `git.previous-${dependencies.now()}`))).toBe(false)
  })

  it('rejects replacing an existing managed Git while any worker is active', async () => {
    const home = makeHome()
    makeReady(home)
    const dependency = new GitDependency(
      createDependencies(home, { hasActiveWorkers: vi.fn(() => true) }),
    )

    await expect(dependency.install()).rejects.toMatchObject({ code: 'SessionsRunning' })
  })

  it('blocks only PI/Kimi on Windows and keeps other engines startable', async () => {
    await expect(
      assertGitDependencyReady('pi', {
        platform: 'win32',
        dependency: gateDependency('missing'),
      }),
    ).rejects.toThrow('需要 Git for Windows，请到电脑页安装')
    await expect(
      assertGitDependencyReady('kimicode', {
        platform: 'win32',
        dependency: gateDependency('installing'),
      }),
    ).rejects.toThrow('Git for Windows 正在更新，请稍后重试')
    await expect(
      assertGitDependencyReady('pi', {
        platform: 'win32',
        dependency: gateDependency('error'),
      }),
    ).rejects.toThrow('Git for Windows 安装失败，请到电脑页重试')
    await expect(
      assertGitDependencyReady('pi', {
        platform: 'win32',
        dependency: gateDependency('ready'),
      }),
    ).resolves.toBeUndefined()
    await expect(
      assertGitDependencyReady('claude', {
        platform: 'win32',
        dependency: gateDependency('missing'),
      }),
    ).resolves.toBeUndefined()
  })

  it('maps download failures to a visible error and keeps retry possible', async () => {
    const dependencies = createDependencies(makeHome(), {
      download: vi.fn(async () => {
        throw new Error('network down')
      }),
    })
    const dependency = new GitDependency(dependencies)

    await dependency.install()
    await vi.waitFor(() =>
      expect(dependency.getInfo()).resolves.toMatchObject({
        status: 'error',
        errorCode: 'download_failed',
        error: '下载失败，请检查网络或代理后重试',
      }),
    )
  })
})
