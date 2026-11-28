import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODEBUDDY_AUTH_ID,
  readCodeBuddyLoginState,
  resolveCodeBuddyAuthDir,
} from '../../../src/runtime/codebuddy/login-state'

const homes: string[] = []

async function makeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-codebuddy-'))
  homes.push(home)
  return home
}

afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })))
})

async function writeSession(
  dir: string,
  session: unknown,
  options: { loggedOut?: boolean } = {},
): Promise<void> {
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${CODEBUDDY_AUTH_ID}.info`)
  await writeFile(file, typeof session === 'string' ? session : JSON.stringify(session))
  if (options.loggedOut) await writeFile(`${file}.logged-out`, '')
}

const validSession = {
  auth: { refreshExpiresAt: Date.now() + 60_000, accessToken: 'secret-token' },
  account: { nickname: '测试昵称', userId: 'u1' },
}

describe('resolveCodeBuddyAuthDir', () => {
  it('uses the CLI sharedDataPath per platform', () => {
    expect(resolveCodeBuddyAuthDir({ platform: 'darwin', home: '/Users/tester', env: {} })).toBe(
      '/Users/tester/Library/Application Support/CodeBuddyExtension/Data/Public/auth',
    )
    expect(
      resolveCodeBuddyAuthDir({
        platform: 'win32',
        home: 'C:\\Users\\win',
        env: { LOCALAPPDATA: 'C:\\Users\\win\\AppData\\Local' },
      }),
    ).toBe(join('C:\\Users\\win\\AppData\\Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth'))
    expect(
      resolveCodeBuddyAuthDir({
        platform: 'linux',
        home: '/home/ubuntu',
        env: { XDG_DATA_HOME: '/home/ubuntu/.local/share' },
      }),
    ).toBe('/home/ubuntu/.local/share/CodeBuddyExtension/Data/Public/auth')
  })
})

describe('readCodeBuddyLoginState', () => {
  it('reports the logged-in account and never returns tokens', async () => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    await writeSession(dir, validSession)

    const state = await readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })

    expect(state).toEqual({ state: 'logged-in', accountName: '测试昵称' })
    expect(JSON.stringify(state)).not.toContain('secret-token')
  })

  it('treats the logout marker as signed out even when the session file is intact', async () => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    await writeSession(dir, validSession, { loggedOut: true })

    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'none',
      accountName: null,
    })
  })

  it.each([
    ['missing file', undefined, false],
    ['broken JSON', '{not json', false],
    ['missing auth', { account: { nickname: '测试昵称' } }, false],
    ['missing account', { auth: { refreshExpiresAt: Date.now() + 60_000 } }, false],
    ['string payload', '"hello"', false],
  ])('degrades %s to signed out', async (_label, payload, loggedOut) => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    if (payload !== undefined) await writeSession(dir, payload, { loggedOut })
    else await mkdir(dir, { recursive: true })

    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'none',
      accountName: null,
    })
  })

  it.each([
    ['refreshExpiresAt', { refreshExpiresAt: Date.now() - 1_000, expiresAt: Date.now() + 60_000 }],
    ['expiresAt fallback', { expiresAt: Date.now() - 1_000 }],
  ])('treats an expired %s as signed out', async (_label, auth) => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    await writeSession(dir, { auth, account: { nickname: '测试昵称' } })

    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'none',
      accountName: null,
    })
  })

  it('keeps the login but drops an encrypted nickname', async () => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    await writeSession(dir, {
      auth: { refreshExpiresAt: Date.now() + 60_000 },
      account: { nickname: { $wbEncrypted: 'cipher' } },
    })

    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'logged-in',
      accountName: null,
    })
  })

  it('trims the nickname and treats a blank one as absent', async () => {
    const home = await makeHome()
    const dir = resolveCodeBuddyAuthDir({ platform: 'darwin', home, env: {} })
    await writeSession(dir, {
      auth: { refreshExpiresAt: Date.now() + 60_000 },
      account: { nickname: '  测试昵称  ' },
    })
    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'logged-in',
      accountName: '测试昵称',
    })

    await writeSession(dir, {
      auth: { refreshExpiresAt: Date.now() + 60_000 },
      account: { nickname: '   ' },
    })
    await expect(readCodeBuddyLoginState({ platform: 'darwin', home, env: {} })).resolves.toEqual({
      state: 'logged-in',
      accountName: null,
    })
  })
})
