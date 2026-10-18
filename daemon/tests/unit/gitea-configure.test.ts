import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  canonicalTeaPlatform,
  configureGitea,
  giteaClear,
  giteaStatus,
  readNetrcEntry,
  readTeaLogins,
  removeNetrcEntry,
  removeTeaLogins,
  resolveHomeDir,
  resolveTeaDownloadUrl,
  selectTeaTool,
  upsertNetrc,
  validateTeaToolFile,
} from '../../src/services/gitea-configure'
import { teaConfigPathForEnvironment, teaLoginName } from '../../src/services/tea-config-path'

const HOST = 'gitea.example.com:13300'
const GITEA_URL = 'http://' + HOST

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gitea-conf-'))
  writeFileSync(join(dir, '.netrc'), '', { mode: 0o600 })
  return dir
}

function baseEnv(home: string): Record<string, string> {
  return { HOME: home, PATH: join(home, '.local', 'bin') + ':/usr/bin:/bin' }
}

describe('netrc helpers', () => {
  it('keeps other machines and replaces only the target host (no port)', () => {
    const original = 'machine other.host login bob password secret\n'
    const next = upsertNetrc(original, 'gitea.example.com', 'alice', 'tok')
    expect(next).toContain('machine other.host login bob password secret')
    expect(next).toContain('machine gitea.example.com login alice password tok')
    expect(readNetrcEntry(next, 'other.host')).toEqual({ login: 'bob', password: 'secret' })
    expect(readNetrcEntry(next, 'gitea.example.com')).toEqual({ login: 'alice', password: 'tok' })
    // 带端口的 machine 不匹配（libcurl 按 hostname 匹配）
    expect(readNetrcEntry(next, HOST)).toBeNull()
  })

  it('removes only the target block', () => {
    const original =
      'machine a login u password p\nmachine b\n login v password q\nmachine c login w password r\n'
    const result = removeNetrcEntry(original, 'b')
    expect(result.removed).toBe(true)
    expect(result.content).toContain('machine a login u password p')
    expect(result.content).toContain('machine c login w password r')
    expect(result.content).not.toContain('login v')
  })

  it('preserves macdef macro bodies and removes every same-host block', () => {
    const original =
      [
        'machine a login u password p',
        'macdef upload',
        '  put $1',
        '',
        'machine b login old password old',
        'machine b login newer password newer',
        'machine c login w password r',
      ].join('\n') + '\n'
    const next = upsertNetrc(original, 'b', 'alice', 'tok')
    expect(next).toContain('macdef upload\n  put $1\n\n')
    expect(next.match(/machine b login/g)).toHaveLength(1)
    expect(next).toContain('machine b login alice password tok')
    expect(next).toContain('machine c login w password r')
  })
})

describe('tea config helpers', () => {
  it('reads and removes only our namespaced logins', () => {
    const raw = JSON.stringify({
      logins: [
        { name: 'beecodeai-a:1', url: 'http://a:1', token: 'x' },
        { name: 'user-own', url: 'http://a:1', token: 'y' },
        { name: 'beecodeai-b:2', url: 'http://b:2', token: 'z' },
      ],
      preferences: { editor: true },
    })
    const logins = readTeaLogins(raw)
    expect(logins.map((entry) => entry.name).sort()).toEqual([
      'beecodeai-a:1',
      'beecodeai-b:2',
      'user-own',
    ])
    const removed = removeTeaLogins(raw, new Set(['beecodeai-a:1']))
    expect(removed.removed).toEqual(['beecodeai-a:1'])
    expect(removed.content).toContain('user-own')
    expect(removed.content).toContain('beecodeai-b:2')
    expect(removed.content).not.toContain('beecodeai-a:1')
  })

  it('resolves the tea config path per platform', () => {
    expect(teaConfigPathForEnvironment('linux', { HOME: '/home/u' })).toBe(
      '/home/u/.config/tea/config.yml',
    )
    expect(teaConfigPathForEnvironment('darwin', { HOME: '/Users/u' })).toBe(
      '/Users/u/Library/Application Support/tea/config.yml',
    )
    expect(
      teaConfigPathForEnvironment('win32', {
        HOME: 'C:/Users/u',
        LOCALAPPDATA: 'C:/Users/u/AppData/Local',
      }),
    ).toBe('C:/Users/u/AppData/Local/tea/config.yml')
    expect(teaConfigPathForEnvironment('linux', { XDG_CONFIG_HOME: '/xdg', HOME: '/home/u' })).toBe(
      '/xdg/tea/config.yml',
    )
  })

  it('builds the login name from the host', () => {
    expect(teaLoginName(HOST)).toBe('beecodeai-' + HOST)
  })
})

describe('tea artifact selection', () => {
  it('picks the matching platform/arch tool only', () => {
    const tools = [
      { tool: 'tea', version: '0.16.0', platform: 'linux', arch: 'x64', file: 'a', sha256: 's' },
      { tool: 'tea', version: '0.16.0', platform: 'macos', arch: 'arm64', file: 'b', sha256: 't' },
    ]
    expect(selectTeaTool(tools, 'macos', 'arm64')?.file).toBe('b')
    expect(selectTeaTool(tools, 'windows', 'x64')).toBeNull()
    expect(
      selectTeaTool(
        [
          {
            tool: 'tea',
            version: '0.15.0',
            platform: 'linux',
            arch: 'x64',
            file: 'a',
            sha256: 's',
          },
        ],
        'linux',
        'x64',
      ),
    ).toBeNull()
    expect(canonicalTeaPlatform('darwin')).toBe('macos')
    expect(canonicalTeaPlatform('win32')).toBe('windows')
  })
})

describe('tea download URL guard', () => {
  it('accepts plain file names and rejects traversal / absolute paths', () => {
    expect(validateTeaToolFile('tea-0.16.0-linux-amd64')).toBeNull()
    expect(validateTeaToolFile('../evil')).not.toBeNull()
    expect(validateTeaToolFile('a/b')).not.toBeNull()
    expect(validateTeaToolFile('C:evil')).not.toBeNull()
    expect(resolveTeaDownloadUrl('http://s.test', 'b1', 'tea-x')).toBe('http://s.test/dl/b1/tea-x')
    expect(() => resolveTeaDownloadUrl('http://s.test', 'b1', '../x')).toThrow()
    expect(() => resolveTeaDownloadUrl('http://s.test', 'b1/../..', 'x')).toThrow()
  })
})

describe('resolveHomeDir', () => {
  it('falls back to USERPROFILE then HOMEDRIVE+HOMEPATH', () => {
    expect(resolveHomeDir({ HOME: '/home/u' })).toBe('/home/u')
    expect(resolveHomeDir({ USERPROFILE: 'C:/Users/u' })).toBe('C:/Users/u')
    expect(resolveHomeDir({ HOMEDRIVE: 'C:', HOMEPATH: '/Users/u' })).toBe('C:/Users/u')
  })
})

describe('configure/status/clear', () => {
  it('writes netrc + git identity and reports tea warning when unavailable', async () => {
    const home = tempHome()
    try {
      const result = await configureGitea(
        {
          giteaUrl: GITEA_URL,
          username: 'alice',
          token: 'tok',
          userName: 'Alice',
          userEmail: 'alice@example.com',
        },
        { environment: baseEnv(home), platform: 'linux', buildId: null, serverUrl: null },
      )
      expect(result.ok).toBe(true)
      expect(result.gitIdentityConfigured).toBe(true)
      expect(result.teaInstalled).toBe(false)
      expect(result.warnings.join(' ')).toContain('tea')
      expect(
        readNetrcEntry(readFileSync(join(home, '.netrc'), 'utf8'), 'gitea.example.com'),
      ).toEqual({
        login: 'alice',
        password: 'tok',
      })
      expect(statSync(join(home, '.netrc')).mode & 0o777).toBe(0o600)
      expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toContain('Alice')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('downloads tea from the same build metadata and verifies sha256', async () => {
    const home = tempHome()
    try {
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      const sha = createHash('sha256').update(bin).digest('hex')
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/metadata.json'))
          return new Response(
            JSON.stringify({
              buildId: 'acc-1',
              tools: [
                {
                  tool: 'tea',
                  version: '0.16.0',
                  platform: 'linux',
                  arch: process.arch,
                  file: 'tea-0.16.0-linux-x64',
                  sha256: sha,
                },
              ],
            }),
            { status: 200 },
          )
        return new Response(bin, { status: 200 })
      }) as unknown as typeof fetch
      const result = await configureGitea(
        {
          giteaUrl: GITEA_URL,
          username: 'alice',
          token: 'tok',
          userName: 'Alice',
          userEmail: 'alice@example.com',
        },
        {
          environment: baseEnv(home),
          platform: 'linux',
          arch: process.arch,
          buildId: 'acc-1',
          serverUrl: 'http://server.test',
          fetchImpl,
        },
      )
      expect(result.teaInstalled).toBe(true)
      const installed = join(home, '.local', 'bin', 'tea')
      expect(existsSync(installed)).toBe(true)
      expect(readFileSync(installed).toString()).toBe(bin.toString())
      expect(statSync(installed).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('clear removes all reserved beecodeai- logins (even user-named same prefix) and keeps non-prefix', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      writeFileSync(
        join(home, '.netrc'),
        'machine gitea.example.com login alice password tok\nmachine other login bob password x\n',
        { mode: 0o600 },
      )
      const configPath = teaConfigPathForEnvironment('linux', env)
      const configDir = join(home, '.config', 'tea')
      mkdirSync(configDir, { recursive: true })
      writeFileSync(
        configPath as string,
        JSON.stringify({
          logins: [
            { name: teaLoginName(HOST), url: GITEA_URL, token: 't' },
            { name: 'beecodeai-stale:9', url: 'http://stale:9', token: 's' },
            { name: 'beecodeai-user-choice', url: 'http://choice:1', token: 'c' },
            { name: 'user-own', url: GITEA_URL, token: 'u' },
          ],
        }),
        { mode: 0o600 },
      )
      const result = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: env, platform: 'linux' },
      )
      expect(result.netrcCleared).toBe(true)
      expect(result.teaLoginCleared).toBe(true)
      const netrc = readFileSync(join(home, '.netrc'), 'utf8')
      expect(netrc).toContain('machine other login bob password x')
      expect(netrc).not.toContain('gitea.example.com')
      const teaConfig = readFileSync(configPath as string, 'utf8')
      expect(teaConfig).not.toContain('beecodeai-')
      expect(teaConfig).not.toContain('beecodeai-user-choice')
      expect(teaConfig).toContain('user-own')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('status compares git identity with the owner and checks netrc/tea login', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      writeFileSync(join(home, '.netrc'), 'machine gitea.example.com login alice password tok\n', {
        mode: 0o600,
      })
      const status = await giteaStatus(
        { giteaUrl: GITEA_URL, userName: 'Alice', userEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(status.configured).toBe(true)
      expect(status.username).toBe('alice')
      expect(status.teaInstalled).toBe(false)
      expect(status.teaLoginConfigured).toBe(false)
      expect(status.gitIdentityConfigured).toBe(false)
      expect(status.warnings.length).toBeGreaterThan(0)
      expect(status.warnings.join(' ')).toContain('电脑所有者')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('treats a non-executable PATH tea as not installed', async () => {
    const home = tempHome()
    try {
      const binDir = join(home, '.local', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, 'tea'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const status = await giteaStatus(
        { giteaUrl: GITEA_URL, userName: 'Alice', userEmail: 'alice@example.com' },
        { environment: baseEnv(home), platform: 'linux' },
      )
      expect(status.teaInstalled).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports a broken PATH tea in the warning when no artifact channel is available', async () => {
    const home = tempHome()
    try {
      const binDir = join(home, '.local', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, 'tea'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const result = await configureGitea(
        {
          giteaUrl: GITEA_URL,
          username: 'alice',
          token: 'tok',
          userName: 'Alice',
          userEmail: 'alice@example.com',
        },
        { environment: baseEnv(home), platform: 'linux', buildId: null, serverUrl: null },
      )
      expect(result.teaInstalled).toBe(false)
      expect(result.warnings.join(' ')).toContain('PATH 中的 tea 无法执行')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reinstalls a broken PATH tea and verifies it before reporting teaInstalled', async () => {
    const home = tempHome()
    try {
      const binDir = join(home, '.local', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, 'tea'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      const sha = createHash('sha256').update(bin).digest('hex')
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/metadata.json'))
          return new Response(
            JSON.stringify({
              buildId: 'acc-1',
              tools: [
                {
                  tool: 'tea',
                  version: '0.16.0',
                  platform: 'linux',
                  arch: process.arch,
                  file: 'tea-0.16.0-linux-x64',
                  sha256: sha,
                },
              ],
            }),
            { status: 200 },
          )
        return new Response(bin, { status: 200 })
      }) as unknown as typeof fetch
      const result = await configureGitea(
        {
          giteaUrl: GITEA_URL,
          username: 'alice',
          token: 'tok',
          userName: 'Alice',
          userEmail: 'alice@example.com',
        },
        {
          environment: baseEnv(home),
          platform: 'linux',
          arch: process.arch,
          buildId: 'acc-1',
          serverUrl: 'http://server.test',
          fetchImpl,
        },
      )
      expect(result.teaInstalled).toBe(true)
      expect(readFileSync(join(binDir, 'tea')).toString()).toBe(bin.toString())
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
