import {
  chmodSync,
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
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clampStepTimeoutMs,
  type GiteaServiceOptions,
  giteaClear,
  giteaStatus,
  readNetrcEntry,
  readTeaLogins,
  removeNetrcEntry,
  removeTeaLogins,
  resetGiteaServiceState,
  resolveHomeDir,
  startGiteaConfigure,
  upsertNetrc,
} from '../../src/services/gitea-configure'
import { teaConfigPathForEnvironment, teaLoginName } from '../../src/services/tea-config-path'

// 单测用假二进制替换清单里的期望 sha256/URL；官方清单本身另有用例逐项锁住。
const teaArtifactOverride = vi.hoisted(() => ({
  current: null as { file: string } | null,
}))

vi.mock('../../src/services/tea-artifact', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/tea-artifact')>()
  return {
    ...actual,
    teaArtifactFor: (platform: NodeJS.Platform, arch: string, version: string) => {
      const artifact = actual.teaArtifactFor(platform, arch, version)
      const override = teaArtifactOverride.current
      if (!artifact || !override) return artifact
      return {
        ...artifact,
        file: override.file,
        url: 'http://official.test/' + override.file,
      }
    },
  }
})

// 模拟 HOME 缺失（resolveHomeDir 的 os.homedir 兜底），用于 giteaClear 的 no-HOME 用例。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => '' }
})

const HOST = 'gitea.example.com:13300'
const GITEA_URL = 'http://' + HOST
/** 用户可见 message 不得出现绝对路径（POSIX 连续路径段或 Windows 盘符）。 */
const ABS_PATH_RE = /(?:\/[\w.-]+){2,}|[A-Za-z]:\\/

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

describe('tea artifact manifest', () => {
  // 官方文件名必须带版本前缀：少前缀会让 dl.gitea.com 返回 404（44355 回归）。
  it('builds the official file name and url for every supported target and version', async () => {
    const actual = await vi.importActual<typeof import('../../src/services/tea-artifact')>(
      '../../src/services/tea-artifact',
    )
    const targets = [
      { platform: 'linux', arch: 'x64', file: 'tea-0.16.0-linux-amd64' },
      { platform: 'linux', arch: 'arm64', file: 'tea-0.16.0-linux-arm64' },
      // Android 上 process.platform 是 android，仍然取上游 linux-arm64 制品（45252）。
      { platform: 'android', arch: 'arm64', file: 'tea-0.16.0-linux-arm64' },
      { platform: 'darwin', arch: 'x64', file: 'tea-0.16.0-darwin-amd64' },
      { platform: 'darwin', arch: 'arm64', file: 'tea-0.16.0-darwin-arm64' },
      { platform: 'win32', arch: 'x64', file: 'tea-0.16.0-windows-amd64.exe' },
    ] as const
    for (const { platform, arch, file } of targets) {
      expect(actual.isTeaTargetSupported(platform, arch)).toBe(true)
      expect(actual.teaArtifactFor(platform, arch, '0.16.0')).toEqual({
        file,
        url: 'https://dl.gitea.com/tea/0.16.0/' + file,
      })
    }
    expect(actual.teaArtifactFor('linux', 'x64', '0.17.0')?.file).toBe('tea-0.17.0-linux-amd64')
    expect(actual.isTeaTargetSupported('linux', 'ia32')).toBe(false)
    expect(actual.isTeaTargetSupported('freebsd', 'x64')).toBe(false)
    expect(actual.teaArtifactFor('linux', 'ia32', '0.16.0')).toBeNull()
    expect(() => actual.teaArtifactFor('linux', 'x64', '0.16.0;rm -rf /')).toThrow()
  })

  it('reads latest.version from the official version.json', async () => {
    const actual = await vi.importActual<typeof import('../../src/services/tea-artifact')>(
      '../../src/services/tea-artifact',
    )
    expect(actual.parseTeaLatestVersion('{"latest":{"version":"1.2.3"}}')).toBe('1.2.3')
    expect(actual.parseTeaLatestVersion('{"latest":{"version":"1.2.3-rc.1"}}')).toBe('1.2.3-rc.1')
    expect(() => actual.parseTeaLatestVersion('{')).toThrow()
    expect(() => actual.parseTeaLatestVersion('{"latest":{}}')).toThrow()
    expect(() => actual.parseTeaLatestVersion('{"latest":{"version":"../evil"}}')).toThrow()
  })
})

describe('resolveHomeDir', () => {
  it('falls back to USERPROFILE then HOMEDRIVE+HOMEPATH', () => {
    expect(resolveHomeDir({ HOME: '/home/u' })).toBe('/home/u')
    expect(resolveHomeDir({ USERPROFILE: 'C:/Users/u' })).toBe('C:/Users/u')
    expect(resolveHomeDir({ HOMEDRIVE: 'C:', HOMEPATH: '/Users/u' })).toBe('C:/Users/u')
  })
})

afterEach(() => {
  teaArtifactOverride.current = null
  vi.restoreAllMocks()
  resetGiteaServiceState()
})

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 800; i += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('timeout waiting for ' + label)
}

async function settle(options: GiteaServiceOptions, giteaUrl = GITEA_URL) {
  let last: Awaited<ReturnType<typeof giteaStatus>> | null = null
  for (let i = 0; i < 800; i += 1) {
    last = await giteaStatus(
      { giteaUrl, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
      options,
    )
    if (last.status !== 'configuring') return last
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error('configure did not settle')
}

function configureInput() {
  return {
    giteaUrl: GITEA_URL,
    giteaUsername: 'alice',
    token: 'tok',
    gitUserName: 'Alice',
    gitUserEmail: 'alice@example.com',
  }
}

/** 默认让 tea 下载立即失败：不联网，install 用例需要成功路径时再显式注入 fetchImpl。 */
const offlineFetch = (async () => new Response('', { status: 503 })) as unknown as typeof fetch

function offlineOptions(
  home: string,
  extra: Partial<GiteaServiceOptions> = {},
): GiteaServiceOptions {
  return { environment: baseEnv(home), platform: 'linux', fetchImpl: offlineFetch, ...extra }
}

/** 让 ensureTea 用假二进制走完下载；版本查询与二进制都由 fake fetch 返回。 */
function useFakeTeaArtifact(): void {
  teaArtifactOverride.current = { file: 'tea-0.16.0-linux-x64' }
}

const TEA_VERSION_BODY = JSON.stringify({ latest: { version: '0.16.0' } })

function teaFakeFetch(bin: Buffer, file = 'tea-0.16.0-linux-x64'): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === 'https://dl.gitea.com/tea/version.json') {
      return new Response(TEA_VERSION_BODY, { status: 200 })
    }
    expect(url).toBe('http://official.test/' + file)
    return new Response(bin, { status: 200 })
  }) as typeof fetch
}

describe('clampStepTimeoutMs', () => {
  it('never exceeds the remaining task budget', () => {
    expect(clampStepTimeoutMs(20_000, 5_000)).toBe(5_000)
    expect(clampStepTimeoutMs(20_000, 30_000)).toBe(20_000)
    expect(clampStepTimeoutMs(20_000, -1)).toBe(0)
  })
})

describe('configure: git identity only fills missing', () => {
  it('keeps an existing complete global identity and reports kept', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Bob\n\temail = bob@example.com\n')
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.gitIdentity).toBe('setOther')
      expect(
        status.messages.some((m) => m.code === 'gitea_git_identity_kept' && m.level === 'info'),
      ).toBe(true)
      expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toContain('Bob')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fills only the missing email and maps setOwner from the re-read value', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Alice\n')
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.gitIdentity).toBe('setOwner')
      const config = readFileSync(join(home, '.gitconfig'), 'utf8')
      expect(config).toContain('Alice')
      expect(config).toContain('alice@example.com')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fills only the missing name', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.gitconfig'), '[user]\n\temail = alice@example.com\n')
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.gitIdentity).toBe('setOwner')
      const config = readFileSync(join(home, '.gitconfig'), 'utf8')
      expect(config).toContain('Alice')
      expect(config).toContain('alice@example.com')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fills both when unset and writes netrc 0600', async () => {
    const home = tempHome()
    try {
      const options = offlineOptions(home)
      const first = await startGiteaConfigure(configureInput(), options)
      expect(first.status).toBe('configuring')
      const status = await settle(options)
      expect(status.gitIdentity).toBe('setOwner')
      expect(status.tea).toBe('missing')
      expect(
        readNetrcEntry(readFileSync(join(home, '.netrc'), 'utf8'), 'gitea.example.com'),
      ).toEqual({
        login: 'alice',
        password: 'tok',
      })
      expect(statSync(join(home, '.netrc')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('configure task lifecycle', () => {
  it('runs the steps in order', async () => {
    const home = tempHome()
    try {
      const steps: string[] = []
      const options = offlineOptions(home, {
        onStep: (step) => {
          steps.push(step)
        },
      })
      await startGiteaConfigure(configureInput(), options)
      await settle(options)
      expect(steps).toEqual(['netrc', 'git-identity', 'tea-install', 'tea-login'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('single-flights: a second configure on the same url returns the running task', async () => {
    const home = tempHome()
    try {
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let blocked = true
      const options = offlineOptions(home, {
        onStep: async (step) => {
          if (step === 'git-identity' && blocked) {
            blocked = false
            await gate
          }
        },
      })
      const first = await startGiteaConfigure(configureInput(), options)
      expect(first.status).toBe('configuring')
      const second = await startGiteaConfigure(configureInput(), options)
      expect(second.status).toBe('configuring')
      release()
      const status = await settle(options)
      expect(status.status).not.toBe('configuring')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('clear invalidates a running configure task before returning status', async () => {
    const home = tempHome()
    try {
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let blocked = true
      const options = offlineOptions(home, {
        onStep: async (step) => {
          if (step === 'git-identity' && blocked) {
            blocked = false
            await gate
          }
        },
      })
      await startGiteaConfigure(configureInput(), options)
      const cleared = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: baseEnv(home), platform: 'linux' },
      )
      expect(cleared.status).not.toBe('configuring')
      expect(cleared.status).toBe('not-configured')
      release()
      await new Promise((resolve) => setTimeout(resolve, 50))
      // 被作废的任务不能再补写 git 身份
      expect(existsSync(join(home, '.gitconfig'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('times out via the injected clock and keeps status on disk facts', async () => {
    const home = tempHome()
    try {
      let clock = 1_000
      const options = offlineOptions(home, {
        now: () => clock,
        onStep: (step) => {
          if (step === 'netrc') clock = 1_000_000
        },
      })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.status).toBe('not-configured')
      const error = status.messages.find((m) => m.code === 'gitea_configure_timeout')
      expect(error?.level).toBe('error')
      expect(
        readNetrcEntry(readFileSync(join(home, '.netrc'), 'utf8'), 'gitea.example.com'),
      ).toBeNull()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports one tea warning carrying the failure reason', async () => {
    const home = tempHome()
    try {
      useFakeTeaArtifact()
      const options = offlineOptions(home, {
        fetchImpl: (async () => new Response('', { status: 503 })) as unknown as typeof fetch,
      })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const teaWarnings = status.messages.filter((m) => m.code === 'gitea_tea_missing')
      expect(teaWarnings).toHaveLength(1)
      expect(teaWarnings[0]?.message).toContain('tea 安装失败')
      expect(status.tea).toBe('missing')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('giteaStatus', () => {
  it('reports not-configured/partial/ready and derives tea + gitIdentity', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      // not-configured + tea missing
      let status = await giteaStatus(
        { giteaUrl: GITEA_URL, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(status.status).toBe('not-configured')
      expect(status.tea).toBe('missing')
      expect(status.messages.some((m) => m.code === 'gitea_tea_missing')).toBe(true)

      // netrc + owner identity → partial（tea missing）
      writeFileSync(join(home, '.netrc'), 'machine gitea.example.com login alice password tok\n', {
        mode: 0o600,
      })
      writeFileSync(
        join(home, '.gitconfig'),
        '[user]\n\tname = Alice\n\temail = alice@example.com\n',
      )
      status = await giteaStatus(
        { giteaUrl: GITEA_URL, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(status.status).toBe('partial')
      expect(status.gitIdentity).toBe('setOwner')
      expect(status.giteaUsername).toBe('alice')

      // install fake tea + login → ready
      const binDir = join(home, '.local', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeFileSync(join(binDir, 'tea'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const configPath = teaConfigPathForEnvironment('linux', env) as string
      mkdirSync(join(home, '.config', 'tea'), { recursive: true })
      writeFileSync(
        configPath,
        JSON.stringify({ logins: [{ name: teaLoginName(HOST), url: GITEA_URL, token: 't' }] }),
        { mode: 0o600 },
      )
      status = await giteaStatus(
        { giteaUrl: GITEA_URL, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(status.status).toBe('ready')
      expect(status.tea).toBe('loggedIn')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('without a giteaUrl tea is at most installed and giteaUsername is empty', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      mkdirSync(join(home, '.local', 'bin'), { recursive: true })
      writeFileSync(join(home, '.local', 'bin', 'tea'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const status = await giteaStatus(
        { gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(['missing', 'installed']).toContain(status.tea)
      expect(status.tea).not.toBe('loggedIn')
      expect(status.giteaUsername).toBeUndefined()
      expect(status.status).toBe('not-configured')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('giteaClear', () => {
  it('removes the netrc entry and returns the post-clear status', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      writeFileSync(
        join(home, '.netrc'),
        'machine gitea.example.com login alice password tok\nmachine other login bob password x\n',
        { mode: 0o600 },
      )
      const result = await giteaClear(
        { giteaUrl: GITEA_URL, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        { environment: env, platform: 'linux' },
      )
      expect(result.status).toBe('not-configured')
      const netrc = readFileSync(join(home, '.netrc'), 'utf8')
      expect(netrc).toContain('machine other login bob password x')
      expect(netrc).not.toContain('gitea.example.com')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports gitea_device_not_cleared when a tea login cannot be deleted', async () => {
    const home = tempHome()
    try {
      const env = baseEnv(home)
      writeFileSync(join(home, '.netrc'), 'machine gitea.example.com login alice password tok\n', {
        mode: 0o600,
      })
      mkdirSync(join(home, '.local', 'bin'), { recursive: true })
      writeFileSync(
        join(home, '.local', 'bin', 'tea'),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nif [ "$1" = "login" ] && [ "$2" = "delete" ]; then exit 1; fi\nexit 0\n',
        { mode: 0o755 },
      )
      const configPath = teaConfigPathForEnvironment('linux', env) as string
      mkdirSync(join(home, '.config', 'tea'), { recursive: true })
      writeFileSync(
        configPath,
        JSON.stringify({ logins: [{ name: teaLoginName(HOST), url: GITEA_URL, token: 't' }] }),
        { mode: 0o600 },
      )
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const result = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: env, platform: 'linux' },
      )
      expect(result.status).toBe('not-configured')
      const error = result.messages.find((m) => m.code === 'gitea_device_not_cleared')
      expect(error?.level).toBe('error')
      expect(error?.message).toBe('本机凭据未完全清除：tea 登录 ' + teaLoginName(HOST) + ' 未删除')
      expect(error?.message).not.toContain('Command failed')
      expect(error?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes('Command failed')).toBe(true)
      expect(warnIncludes(join(home, '.local', 'bin', 'tea'))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('configure first response and signals', () => {
  it('returns a configuring/queued first response even when the task finishes immediately', async () => {
    const home = tempHome()
    try {
      const options = offlineOptions(home)
      const first = await startGiteaConfigure(configureInput(), options)
      expect(first.status).toBe('configuring')
      expect(first.step).toBe('queued')
      const settled = await settle(options)
      expect(settled.status).not.toBe('configuring')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('reports gitea_git_identity_failed when git config read fails unexpectedly', async () => {
    const home = tempHome()
    try {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true })
      writeFileSync(
        join(home, '.local', 'bin', 'git'),
        '#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "--global" ] && [ "$3" = "--get" ]; then exit 2; fi\nexit 0\n',
        { mode: 0o755 },
      )
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const warning = status.messages.find((m) => m.code === 'gitea_git_identity_failed')
      expect(warning?.level).toBe('warning')
      expect(warning?.message).toBe('未找到 git 或设置全局 git 身份失败；安装 git 后重新配置')
      expect(warning?.message).not.toContain('Command failed')
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes('Command failed')).toBe(true)
      expect(warnIncludes('git config')).toBe(true)
      // 读失败被当成「未设置」时这里会写出 .gitconfig；必须没有写入。
      expect(existsSync(join(home, '.gitconfig'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('keeps the git identity warning and the later timeout error together', async () => {
    const home = tempHome()
    try {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true })
      writeFileSync(
        join(home, '.local', 'bin', 'git'),
        '#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "--global" ] && [ "$3" = "--get" ]; then exit 2; fi\nexit 0\n',
        { mode: 0o755 },
      )
      let clock = 1_000
      const options = offlineOptions(home, {
        now: () => clock,
        onStep: (step) => {
          if (step === 'tea-install') clock = 1_000_000
        },
      })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const codes = status.messages.map((m) => m.code)
      expect(codes).toContain('gitea_git_identity_failed')
      expect(codes).toContain('gitea_configure_timeout')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('generation: a newer task invalidates the old one', () => {
  it('lets a new configure for a different url win and stops the old task', async () => {
    const home = tempHome()
    try {
      const urlA = 'http://gitea-a.example.com:13300'
      const urlB = 'http://gitea-b.example.com:13300'
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const stepsA: string[] = []
      const optionsA = offlineOptions(home, {
        onStep: async (step) => {
          stepsA.push(step)
          if (step === 'git-identity') await gate
        },
      })
      await startGiteaConfigure(
        {
          ...configureInput(),
          giteaUrl: urlA,
          giteaUsername: 'alice-a',
          gitUserName: 'AliceA',
          gitUserEmail: 'a@example.com',
        },
        optionsA,
      )
      await waitFor(() => stepsA.includes('git-identity'), 'task A reaches git-identity')

      const optionsB = offlineOptions(home)
      const firstB = await startGiteaConfigure(
        {
          ...configureInput(),
          giteaUrl: urlB,
          giteaUsername: 'bob',
          gitUserName: 'AliceB',
          gitUserEmail: 'b@example.com',
        },
        optionsB,
      )
      expect(firstB.status).toBe('configuring')

      release()
      const settledB = await settle(optionsB, urlB)
      expect(settledB.giteaUsername).toBe('bob')
      // 新任务写入的是 B 的身份；被作废的 A 不得在 release 后覆盖它。
      const gitconfig = readFileSync(join(home, '.gitconfig'), 'utf8')
      expect(gitconfig).toContain('AliceB')
      expect(gitconfig).not.toContain('AliceA')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('does not install the tea binary after a clear during download', async () => {
    const home = tempHome()
    try {
      let downloadStarted = false
      let releaseDownload: () => void = () => undefined
      const downloadGate = new Promise<void>((resolve) => {
        releaseDownload = resolve
      })
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      useFakeTeaArtifact()
      const fetchImpl = (async (input: RequestInfo | URL) => {
        if (String(input) === 'https://dl.gitea.com/tea/version.json') {
          return new Response(TEA_VERSION_BODY, { status: 200 })
        }
        downloadStarted = true
        await downloadGate
        return new Response(bin, { status: 200 })
      }) as typeof fetch
      const options = offlineOptions(home, { fetchImpl })
      await startGiteaConfigure(configureInput(), options)
      await waitFor(() => downloadStarted, 'tea download started')

      const cleared = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: baseEnv(home), platform: 'linux' },
      )
      expect(cleared.status).not.toBe('configuring')
      releaseDownload()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(existsSync(join(home, '.local', 'bin', 'tea'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('giteaStatus extra states', () => {
  it('reports configuring while a task is running', async () => {
    const home = tempHome()
    try {
      let release: () => void = () => undefined
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const options = offlineOptions(home, {
        onStep: async (step) => {
          if (step === 'git-identity') await gate
        },
      })
      await startGiteaConfigure(configureInput(), options)
      const status = await giteaStatus(
        { giteaUrl: GITEA_URL, gitUserName: 'Alice', gitUserEmail: 'alice@example.com' },
        options,
      )
      expect(status.status).toBe('configuring')
      expect(status.step).toBeDefined()
      release()
      await settle(options)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('maps setOther when owner identity is unknown but both global values exist', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Bob\n\temail = bob@example.com\n')
      const status = await giteaStatus(
        { giteaUrl: GITEA_URL },
        { environment: baseEnv(home), platform: 'linux' },
      )
      expect(status.gitIdentity).toBe('setOther')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('giteaClear without HOME', () => {
  it('reports tea login in the not-cleared reason when HOME cannot be resolved', async () => {
    const result = await giteaClear(
      { giteaUrl: GITEA_URL },
      { environment: { PATH: '/usr/bin:/bin' }, platform: 'linux' },
    )
    const error = result.messages.find((m) => m.code === 'gitea_device_not_cleared')
    expect(error?.level).toBe('error')
    expect(error?.message).toContain('tea 登录')
  })
})

describe('tea install', () => {
  it('downloads the tea binary from the official version and writes 0755', async () => {
    const home = tempHome()
    try {
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      useFakeTeaArtifact()
      const fetchImpl = teaFakeFetch(bin)
      const options = offlineOptions(home, { fetchImpl })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.tea).toBe('installed')
      const installed = join(home, '.local', 'bin', 'tea')
      expect(existsSync(installed)).toBe(true)
      expect(readFileSync(installed).toString()).toBe(bin.toString())
      expect(statSync(installed).mode & 0o777).toBe(0o755)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('uses latest.version from version.json in the download url', async () => {
    const home = tempHome()
    try {
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      const fetchImpl = (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === 'https://dl.gitea.com/tea/version.json') {
          return new Response('{"latest":{"version":"1.2.3"}}', { status: 200 })
        }
        expect(url).toBe('https://dl.gitea.com/tea/1.2.3/tea-1.2.3-linux-amd64')
        return new Response(bin, { status: 200 })
      }) as typeof fetch
      const options = offlineOptions(home, { fetchImpl })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.tea).toBe('installed')
      expect(existsSync(join(home, '.local', 'bin', 'tea'))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('does not write tea when the official version lookup fails', async () => {
    const home = tempHome()
    try {
      useFakeTeaArtifact()
      const fetchImpl = (async () => new Response('', { status: 503 })) as unknown as typeof fetch
      const options = offlineOptions(home, { fetchImpl })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      expect(status.tea).toBe('missing')
      expect(existsSync(join(home, '.local', 'bin', 'tea'))).toBe(false)
      const warning = status.messages.find((m) => m.code === 'gitea_tea_missing')
      expect(warning?.message).toContain('tea 安装失败')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('git identity write failure', () => {
  it('reports gitea_git_identity_failed and does not overwrite when a git config write fails', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.gitconfig'), '[user]\n\temail = alice@example.com\n')
      const original = readFileSync(join(home, '.gitconfig'), 'utf8')
      mkdirSync(join(home, '.local', 'bin'), { recursive: true })
      writeFileSync(
        join(home, '.local', 'bin', 'git'),
        '#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "--global" ] && [ "$3" = "--get" ]; then\n  if [ "$4" = "user.email" ]; then echo "alice@example.com"; exit 0; fi\n  exit 1\nfi\nexit 2\n',
        { mode: 0o755 },
      )
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const warning = status.messages.find((m) => m.code === 'gitea_git_identity_failed')
      expect(warning?.level).toBe('warning')
      // 写失败时不得改动/覆盖原有 .gitconfig
      expect(readFileSync(join(home, '.gitconfig'), 'utf8')).toBe(original)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

/** 假 tea：--version 成功；login add 失败。echoToken 时把 token 打到 stderr 再退出 1。 */
function fakeTeaLoginFails(home: string, echoToken: boolean): string {
  const binDir = join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const teaBin = join(binDir, 'tea')
  const add = echoToken
    ? 'if [ "$1" = "login" ] && [ "$2" = "add" ]; then echo "$GITEA_SERVER_TOKEN" >&2; exit 1; fi'
    : 'if [ "$1" = "login" ] && [ "$2" = "add" ]; then echo "login failed" >&2; exit 1; fi'
  writeFileSync(
    teaBin,
    '#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\n' + add + '\nexit 0\n',
    { mode: 0o755 },
  )
  return teaBin
}

describe('用户可见 message 收敛：命令与绝对路径只进日志', () => {
  it('tea 安装失败只给短句，原始 error 进日志', async () => {
    const home = tempHome()
    try {
      // $HOME/.local/bin 用普通文件占位，writeFileAtomicMode 的 mkdir 必然失败并带绝对路径
      mkdirSync(join(home, '.local'), { recursive: true })
      writeFileSync(join(home, '.local', 'bin'), 'placeholder')
      const bin = Buffer.from('#!/bin/sh\necho tea\n')
      useFakeTeaArtifact()
      const fetchImpl = teaFakeFetch(bin)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = offlineOptions(home, { fetchImpl })
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const warning = status.messages.find((m) => m.code === 'gitea_tea_missing')
      expect(warning?.message).toBe('tea 未安装，PR 功能不可用（tea 安装失败，请重试或升级接入器）')
      expect(warning?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes(join(home, '.local', 'bin'))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('.netrc 写入失败只给短句，原始 error 进日志', async () => {
    const home = tempHome()
    try {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = offlineOptions(home)
      chmodSync(home, 0o500)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const error = status.messages.find((m) => m.code === 'gitea_daemon_configure_failed')
      expect(error?.message).toBe('配置失败：写入 .netrc 失败，请重试')
      expect(error?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes(home)).toBe(true)
    } finally {
      chmodSync(home, 0o700)
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('tea 登录命令失败只给短句，原始 error 进日志', async () => {
    const home = tempHome()
    try {
      const teaBin = fakeTeaLoginFails(home, false)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = offlineOptions(home)
      await startGiteaConfigure(configureInput(), options)
      const status = await settle(options)
      const warning = status.messages.find((m) => m.code === 'gitea_tea_login_missing')
      expect(warning?.message).toBe('tea 未登录，PR 功能不可用（tea 命令执行失败，请重试）')
      expect(warning?.message).not.toContain('Command failed')
      expect(warning?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes('Command failed')).toBe(true)
      expect(warnIncludes(teaBin)).toBe(true)
      expect(warnIncludes('login add')).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('tea 登录 stderr 回显 token 时日志脱敏，用户 message 不含 token', async () => {
    const home = tempHome()
    try {
      const teaBin = fakeTeaLoginFails(home, true)
      const token = 'a'.repeat(40)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const options = offlineOptions(home)
      await startGiteaConfigure({ ...configureInput(), token }, options)
      const status = await settle(options)
      const warning = status.messages.find((m) => m.code === 'gitea_tea_login_missing')
      expect(warning?.message).toBe('tea 未登录，PR 功能不可用（tea 命令执行失败，请重试）')
      expect(warning?.message).not.toContain(token)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes('[REDACTED]')).toBe(true)
      expect(warnIncludes(token)).toBe(false)
      expect(warnIncludes('Command failed')).toBe(true)
      expect(warnIncludes(teaBin)).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('.netrc 清理失败只给短句，原始 error 进日志', async () => {
    const home = tempHome()
    try {
      writeFileSync(join(home, '.netrc'), 'machine gitea.example.com login alice password tok\n', {
        mode: 0o600,
      })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      chmodSync(home, 0o500)
      const result = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: baseEnv(home), platform: 'linux' },
      )
      const error = result.messages.find((m) => m.code === 'gitea_device_not_cleared')
      expect(error?.message).toBe('本机凭据未完全清除：.netrc 未清理')
      expect(error?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes(home)).toBe(true)
    } finally {
      chmodSync(home, 0o700)
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('tea 登录清理失败只给短句，原始 error 进日志', async () => {
    const home = tempHome()
    try {
      mkdirSync(join(home, '.config'), { recursive: true })
      writeFileSync(join(home, '.config', 'tea'), 'placeholder')
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const result = await giteaClear(
        { giteaUrl: GITEA_URL },
        { environment: baseEnv(home), platform: 'linux' },
      )
      const error = result.messages.find((m) => m.code === 'gitea_device_not_cleared')
      expect(error?.message).toBe('本机凭据未完全清除：tea 登录未清理')
      expect(error?.message).not.toMatch(ABS_PATH_RE)
      const warnIncludes = (needle: string) =>
        warn.mock.calls.some((call) => call.some((arg) => String(arg).includes(needle)))
      expect(warnIncludes(join(home, '.config', 'tea', 'config.yml'))).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
