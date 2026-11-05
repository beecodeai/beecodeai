import { execFile } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  classifyDeriveFailure,
  ensureGitKey,
  publicKeyFingerprint,
  readGitKey,
} from '../../src/services/git-key'

const run = promisify(execFile)
const dirs: string[] = []

async function tempHome(): Promise<Record<string, string>> {
  const home = await mkdtemp(join(tmpdir(), 'git-key-test-'))
  dirs.push(home)
  await run('mkdir', ['-p', join(home, '.ssh')])
  return { HOME: home }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('publicKeyFingerprint', () => {
  it('matches OpenSSH for a known key (github.com host key)', () => {
    // GitHub 公布的主机键指纹，作为独立已知向量。
    const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
    expect(publicKeyFingerprint(key)).toBe('SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU')
  })

  it('returns undefined for a value without a key blob', () => {
    expect(publicKeyFingerprint('not-a-key')).toBeUndefined()
  })
})

describe('classifyDeriveFailure', () => {
  const withStderr = (text: string) =>
    Object.assign(new Error('ssh-keygen -y failed'), { details: { stderr: Buffer.from(text) } })

  it('treats a passphrase-protected key as usable, not corrupt', () => {
    expect(classifyDeriveFailure(withStderr('incorrect passphrase supplied to decrypt'))).toBe(
      'passphrase',
    )
  })

  it('treats a broken key as corrupt', () => {
    expect(classifyDeriveFailure(withStderr('Load key: error in libcrypto'))).toBe('corrupt')
  })

  it('keeps unknown failures out of the destructive path', () => {
    expect(classifyDeriveFailure(withStderr('something else'))).toBe('unknown')
  })
})

describe('ensureGitKey', () => {
  it('generates a key when none exists', async () => {
    const env = await tempHome()
    const status = await ensureGitKey(env)

    expect(status.exists).toBe(true)
    expect(status.publicKey).toMatch(/^ssh-ed25519 /)
    expect(status.fingerprint).toBe(publicKeyFingerprint(status.publicKey ?? ''))
  })

  it('derives the public key when only the private key is left', async () => {
    const env = await tempHome()
    const made = await ensureGitKey(env)
    await rm(join(env.HOME as string, '.ssh/id_ed25519.pub'))

    const status = await readGitKey(env)

    expect(status.publicKey).toBe(made.publicKey)
    expect(status.fingerprint).toBe(made.fingerprint)
  })

  it('leaves a passphrase-protected key untouched and reports it', async () => {
    const env = await tempHome()
    const keyPath = join(env.HOME as string, '.ssh/id_ed25519')
    await run('ssh-keygen', ['-t', 'ed25519', '-N', 'secret', '-f', keyPath])
    await rm(`${keyPath}.pub`)
    const before = await readFile(keyPath, 'utf8')

    await expect(ensureGitKey(env)).rejects.toThrow(/有口令/)

    const files = await readdir(join(env.HOME as string, '.ssh'))
    expect(files).toEqual(['id_ed25519'])
    expect(await readFile(keyPath, 'utf8')).toBe(before)
  })

  it('backs up a corrupt key before regenerating', async () => {
    const env = await tempHome()
    const keyPath = join(env.HOME as string, '.ssh/id_ed25519')
    await writeFile(keyPath, 'not a key', { mode: 0o600 })

    const status = await ensureGitKey(env)

    expect(status.publicKey).toMatch(/^ssh-ed25519 /)
    const files = await readdir(join(env.HOME as string, '.ssh'))
    expect(files.some((file) => file.includes('.bak-'))).toBe(true)
  })
})
