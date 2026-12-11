import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ensureDeviceGitIdentity,
  ensureGlobalGitIdentity,
  readGlobalGitConfig,
} from '../../src/services/git-identity'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'git-identity-'))
  dirs.push(dir)
  return dir
}

function envFor(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    // 测试机可能有系统级 user.name；只测临时 HOME 的全局配置。
    GIT_CONFIG_NOSYSTEM: '1',
  }
}

function git(home: string, args: string[]): void {
  execFileSync('git', args, { env: envFor(home), cwd: home })
}

function configFile(home: string): string {
  return join(home, '.gitconfig')
}

async function globalConfig(home: string, key: string): Promise<string | null> {
  return await readGlobalGitConfig(key, envFor(home), home)
}

describe('global git identity', () => {
  it('writes both name and email when both are missing', async () => {
    const home = tempHome()

    const result = await ensureGlobalGitIdentity(
      { name: 'Device Owner', email: 'owner@example.test' },
      { environment: envFor(home), cwd: home },
    )

    expect(result).toEqual({ wroteName: true, wroteEmail: true })
    expect(await globalConfig(home, 'user.name')).toBe('Device Owner')
    expect(await globalConfig(home, 'user.email')).toBe('owner@example.test')
  })

  it('leaves an existing global identity byte-for-byte untouched', async () => {
    const home = tempHome()
    git(home, ['config', '--global', 'user.name', 'Existing User'])
    git(home, ['config', '--global', 'user.email', 'existing@example.test'])
    const before = readFileSync(configFile(home), 'utf8')

    const result = await ensureGlobalGitIdentity(
      { name: 'Device Owner', email: 'owner@example.test' },
      { environment: envFor(home), cwd: home },
    )

    expect(result).toEqual({ wroteName: false, wroteEmail: false })
    expect(readFileSync(configFile(home), 'utf8')).toBe(before)
    expect(await globalConfig(home, 'user.name')).toBe('Existing User')
    expect(await globalConfig(home, 'user.email')).toBe('existing@example.test')
  })

  it('fills only the missing name', async () => {
    const home = tempHome()
    git(home, ['config', '--global', 'user.email', 'existing@example.test'])

    const result = await ensureGlobalGitIdentity(
      { name: 'Device Owner', email: 'owner@example.test' },
      { environment: envFor(home), cwd: home },
    )

    expect(result).toEqual({ wroteName: true, wroteEmail: false })
    expect(await globalConfig(home, 'user.name')).toBe('Device Owner')
    expect(await globalConfig(home, 'user.email')).toBe('existing@example.test')
  })

  it('fills only the missing email', async () => {
    const home = tempHome()
    git(home, ['config', '--global', 'user.name', 'Existing User'])

    const result = await ensureGlobalGitIdentity(
      { name: 'Device Owner', email: 'owner@example.test' },
      { environment: envFor(home), cwd: home },
    )

    expect(result).toEqual({ wroteName: false, wroteEmail: true })
    expect(await globalConfig(home, 'user.name')).toBe('Existing User')
    expect(await globalConfig(home, 'user.email')).toBe('owner@example.test')
  })

  it('is a no-op when the server does not send an identity (old server)', async () => {
    const home = tempHome()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await ensureDeviceGitIdentity({}, { environment: envFor(home), cwd: home })
    await ensureDeviceGitIdentity(
      { name: 'Device Owner' },
      { environment: envFor(home), cwd: home },
    )

    expect(existsSync(configFile(home))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('logs without the email and does not throw when git is unavailable', async () => {
    const home = tempHome()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const emptyBin = join(home, 'empty-bin')
    mkdirSync(emptyBin)

    await expect(
      ensureDeviceGitIdentity(
        { name: 'Device Owner', email: 'private@example.test' },
        { environment: { HOME: home, PATH: emptyBin }, cwd: home },
      ),
    ).resolves.toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(1)
    const logged = String(warn.mock.calls[0]?.[0] ?? '')
    expect(logged).toContain('[git-identity]')
    expect(logged).not.toContain('private@example.test')
  })
})
